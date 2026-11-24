"""
Enterprise Multi-Tier Distributed Caching Strategy (Backend Core Tier).

Implements Pillar 3 of the System Scalability Architecture:
- L1 In-Memory Local Cache (Process-Level):
    Implemented via cachetools.TTLCache in Python for sub-millisecond local reads.
    Caches authenticated user profiles, permission scopes, static model metadata, and system flags.
    Default TTL: 5–30 seconds.
- L2 Distributed Cache (Redis / Redis Cluster):
    Telemetry & Counters: Real-time CCTV metrics (fps, inference_ms, active_tracks_count)
                          stored in Redis Hashes (cctv:{cam_id}:metrics) with a 3-second TTL.
    Recent Track Histories: Last 100 historical bounding box coordinates stored in
                            Redis Sorted Sets (cctv:{cam_id}:track_history) for instant replay scrubbing.
    Job Progress: Background video analysis progress percentage stored with atomic updates
                  (SET job:{id}:progress 84 EX 3600).
- Cache Invalidation Protocols:
    Write-Through: Updates to user profiles or camera configurations immediately write to PostgreSQL
                   and invalidate the corresponding Redis key.
    Pub/Sub Invalidation: Updates published to 'cache:invalidate:users:{user_id}' notify all API pods
                          to clear their local L1 memory caches.
- Seamless Fallback:
    Provides automatic, thread-safe in-memory fallback when Redis is unreachable or offline,
    guaranteeing zero downtime and consistent test suite execution.
"""

import asyncio
from datetime import datetime, timezone
import json
import logging
import threading
import time
from typing import Any, Dict, List, Optional, Set, Tuple

import cachetools
from cachetools import TTLCache

from backend.app.core.config import settings

logger = logging.getLogger("uvicorn.error")

try:
    import redis
    import redis.asyncio as aioredis
    from redis.exceptions import ConnectionError as RedisConnectionError, RedisError
except ImportError:
    redis = None  # type: ignore
    aioredis = None  # type: ignore
    RedisConnectionError = Exception  # type: ignore
    RedisError = Exception  # type: ignore


class CacheManager:
    """
    Central multi-tier cache coordinator managing L1 process memory and L2 distributed Redis caching.
    """

    def __init__(self):
        # L1 In-Memory TTLCaches
        # Max 10,000 users, 30s TTL
        self._user_l1 = TTLCache(maxsize=10000, ttl=30)
        # Max 1,000 model metadata entries, 30s TTL
        self._model_l1 = TTLCache(maxsize=1000, ttl=30)
        # Max 500 system configuration entries, 30s TTL
        self._system_l1 = TTLCache(maxsize=500, ttl=30)
        # Thread lock for L1 cache safety
        self._l1_lock = threading.Lock()

        # L2 In-Memory Fallbacks (used when Redis is disconnected)
        self._fallback_hashes: Dict[str, Tuple[Dict[str, str], float]] = {}
        self._fallback_zsets: Dict[str, List[Tuple[float, str]]] = {}
        self._fallback_strings: Dict[str, Tuple[str, float]] = {}
        self._fallback_lock = threading.Lock()

        # Redis connection state
        self._redis: Optional[Any] = None
        self._redis_available: bool = True
        self._last_redis_check: float = 0.0

        # Background Pub/Sub listener task
        self._pubsub_task: Optional[asyncio.Task] = None
        self._pubsub_running: bool = False

    async def get_redis(self) -> Optional[Any]:
        """
        Get or initialize the asynchronous Redis connection pool.
        Backs off gracefully if Redis is offline.
        """
        now = time.time()
        if not self._redis_available and (now - self._last_redis_check) < 10.0:
            return None

        if self._redis is not None:
            return self._redis

        if aioredis is None:
            self._redis_available = False
            return None

        try:
            client = aioredis.from_url(
                settings.REDIS_URL,
                decode_responses=True,
                socket_connect_timeout=1.5,
                socket_timeout=1.5,
            )
            await client.ping()
            self._redis = client
            self._redis_available = True
            logger.info("[CACHE] Successfully connected to Redis distributed cache layer.")
            return self._redis
        except (RedisConnectionError, OSError, Exception) as exc:
            self._redis_available = False
            self._last_redis_check = now
            logger.debug(f"[CACHE] Redis offline or unreachable ({exc}). Using in-memory fallback tier.")
            return None

    # =========================================================================
    # L1 Process-Level In-Memory Cache Methods
    # =========================================================================

    def get_user_l1(self, user_id: str) -> Optional[Dict[str, Any]]:
        """Retrieve user profile dict from L1 in-memory cache (TTL: 30s)."""
        with self._l1_lock:
            return self._user_l1.get(user_id)

    def set_user_l1(self, user_id: str, data: Dict[str, Any]) -> None:
        """Store user profile dict in L1 in-memory cache."""
        with self._l1_lock:
            self._user_l1[user_id] = data

    def invalidate_user_l1(self, user_id: str) -> None:
        """Evict user from local L1 in-memory cache."""
        with self._l1_lock:
            self._user_l1.pop(user_id, None)

    def get_model_l1(self, key: str) -> Optional[Any]:
        """Retrieve model metadata or static configuration from L1 cache (TTL: 30s)."""
        with self._l1_lock:
            return self._model_l1.get(key)

    def set_model_l1(self, key: str, value: Any) -> None:
        """Store model metadata or static configuration in L1 cache."""
        with self._l1_lock:
            self._model_l1[key] = value

    def get_system_l1(self, key: str) -> Optional[Any]:
        """Retrieve system configuration flag from L1 cache."""
        with self._l1_lock:
            return self._system_l1.get(key)

    def set_system_l1(self, key: str, value: Any) -> None:
        """Store system configuration flag in L1 cache."""
        with self._l1_lock:
            self._system_l1[key] = value

    # =========================================================================
    # L2 Distributed Cache: User Profiles (Multi-Tier with L1)
    # =========================================================================

    async def get_user(self, user_id: str) -> Optional[Dict[str, Any]]:
        """
        Hierarchical lookup for user profile:
        1. Check L1 in-memory cache (sub-millisecond).
        2. Check L2 Redis cache.
        3. Returns None on cache miss (caller queries DB).
        """
        # 1. Check L1
        cached_l1 = self.get_user_l1(user_id)
        if cached_l1 is not None:
            return cached_l1

        # 2. Check L2 Redis
        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                raw_json = await redis_client.get(f"user:{user_id}")
                if raw_json:
                    data = json.loads(raw_json)
                    # Populate L1 on L2 hit
                    self.set_user_l1(user_id, data)
                    return data
            except Exception as exc:
                logger.debug(f"[CACHE] Error reading L2 user cache: {exc}")

        return None

    async def set_user(self, user_id: str, data: Dict[str, Any], ttl: int = 120) -> None:
        """
        Populate both L1 in-memory cache and L2 Redis cache.
        """
        # Write to L1
        self.set_user_l1(user_id, data)

        # Write to L2 Redis
        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                await redis_client.set(f"user:{user_id}", json.dumps(data), ex=ttl)
            except Exception as exc:
                logger.debug(f"[CACHE] Error writing L2 user cache: {exc}")

    # =========================================================================
    # L2 Distributed Cache: Real-Time CCTV Telemetry & Counters (3s TTL)
    # =========================================================================

    async def set_cctv_metrics(self, camera_id: str, metrics: Dict[str, Any], ttl: int = 3) -> None:
        """
        Store real-time CCTV metrics in Redis Hash (cctv:{cam_id}:metrics) with a 3-second TTL.
        """
        key = f"cctv:{camera_id}:metrics"
        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                # Stringify metric values for Redis hash
                string_metrics = {k: str(v) for k, v in metrics.items()}
                pipe = redis_client.pipeline()
                pipe.hset(key, mapping=string_metrics)
                pipe.expire(key, ttl)
                await pipe.execute()
                return
            except Exception as exc:
                logger.debug(f"[CACHE] Error updating Redis CCTV telemetry: {exc}")

        # In-memory fallback
        with self._fallback_lock:
            expire_at = time.time() + ttl
            string_metrics = {k: str(v) for k, v in metrics.items()}
            self._fallback_hashes[key] = (string_metrics, expire_at)

    def get_sync_redis(self) -> Optional[Any]:
        """Get or initialize synchronous Redis client for background OS worker threads."""
        if redis is None:
            return None
        now = time.time()
        if not self._redis_available and (now - self._last_redis_check) < 10.0:
            return None
        if hasattr(self, "_sync_redis_client") and self._sync_redis_client is not None:
            return self._sync_redis_client
        try:
            client = redis.Redis.from_url(
                settings.REDIS_URL,
                decode_responses=True,
                socket_connect_timeout=0.5,
                socket_timeout=0.5,
            )
            client.ping()
            self._sync_redis_client = client
            return client
        except Exception:
            self._redis_available = False
            self._last_redis_check = now
            return None

    def set_cctv_metrics_sync(self, camera_id: str, metrics: Dict[str, Any], ttl: int = 3) -> None:
        """
        Thread-safe synchronous variant of set_cctv_metrics for worker threads.
        """
        key = f"cctv:{camera_id}:metrics"
        client = self.get_sync_redis()
        if client is not None:
            try:
                string_metrics = {k: str(v) for k, v in metrics.items()}
                pipe = client.pipeline()
                pipe.hset(key, mapping=string_metrics)
                pipe.expire(key, ttl)
                pipe.execute()
                return
            except Exception:
                pass
        with self._fallback_lock:
            expire_at = time.time() + ttl
            string_metrics = {k: str(v) for k, v in metrics.items()}
            self._fallback_hashes[key] = (string_metrics, expire_at)

    def add_cctv_track_history_sync(
        self,
        camera_id: str,
        frame_number: int,
        tracks: List[Dict[str, Any]],
        timestamp: Optional[float] = None,
        max_history: int = 100,
    ) -> None:
        """
        Thread-safe synchronous variant of add_cctv_track_history for worker threads.
        """
        if timestamp is None:
            timestamp = time.time()
        key = f"cctv:{camera_id}:track_history"
        payload = json.dumps({
            "timestamp": timestamp,
            "frame_number": frame_number,
            "tracks": tracks,
        })
        client = self.get_sync_redis()
        if client is not None:
            try:
                pipe = client.pipeline()
                pipe.zadd(key, {payload: timestamp})
                pipe.zremrangebyrank(key, 0, -(max_history + 1))
                pipe.expire(key, 300)
                pipe.execute()
                return
            except Exception:
                pass
        with self._fallback_lock:
            if key not in self._fallback_zsets:
                self._fallback_zsets[key] = []
            zset = self._fallback_zsets[key]
            zset.append((timestamp, payload))
            zset.sort(key=lambda x: x[0])
            if len(zset) > max_history:
                self._fallback_zsets[key] = zset[-max_history:]

    async def get_cctv_metrics(self, camera_id: str) -> Optional[Dict[str, str]]:
        """
        Retrieve real-time CCTV metrics from Redis hash (cctv:{cam_id}:metrics).
        """
        key = f"cctv:{camera_id}:metrics"
        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                data = await redis_client.hgetall(key)
                if data:
                    return data
            except Exception as exc:
                logger.debug(f"[CACHE] Error reading Redis CCTV telemetry: {exc}")

        # In-memory fallback check
        with self._fallback_lock:
            item = self._fallback_hashes.get(key)
            if item:
                data, expire_at = item
                if time.time() < expire_at:
                    return data
                else:
                    self._fallback_hashes.pop(key, None)
        return None

    # =========================================================================
    # L2 Distributed Cache: Recent Track Histories (Last 100 via Sorted Set)
    # =========================================================================

    async def add_cctv_track_history(
        self,
        camera_id: str,
        frame_number: int,
        tracks: List[Dict[str, Any]],
        timestamp: Optional[float] = None,
        max_history: int = 100,
    ) -> None:
        """
        Store historical bounding box coordinates and track states in Redis Sorted Set
        (ZADD cctv:{cam_id}:track_history timestamp payload) and prune to last 100 entries.
        """
        if timestamp is None:
            timestamp = time.time()

        key = f"cctv:{camera_id}:track_history"
        payload = json.dumps({
            "timestamp": timestamp,
            "frame_number": frame_number,
            "tracks": tracks,
        })

        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                pipe = redis_client.pipeline()
                pipe.zadd(key, {payload: timestamp})
                # Keep only the last `max_history` items (e.g. index 0 to -(max_history+1) removed)
                pipe.zremrangebyrank(key, 0, -(max_history + 1))
                pipe.expire(key, 300)  # 5 min rolling TTL
                await pipe.execute()
                return
            except Exception as exc:
                logger.debug(f"[CACHE] Error adding track history to Redis: {exc}")

        # In-memory fallback
        with self._fallback_lock:
            if key not in self._fallback_zsets:
                self._fallback_zsets[key] = []
            zset = self._fallback_zsets[key]
            zset.append((timestamp, payload))
            # Sort by timestamp ascending
            zset.sort(key=lambda x: x[0])
            if len(zset) > max_history:
                self._fallback_zsets[key] = zset[-max_history:]

    async def get_cctv_track_history(self, camera_id: str, limit: int = 100) -> List[Dict[str, Any]]:
        """
        Retrieve recent historical track points for instant replay scrubbing
        (ordered most recent first).
        """
        key = f"cctv:{camera_id}:track_history"
        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                # ZREVRANGE to get newest entries first
                raw_items = await redis_client.zrevrange(key, 0, limit - 1)
                result = []
                for item in raw_items:
                    try:
                        result.append(json.loads(item))
                    except Exception:
                        pass
                return result
            except Exception as exc:
                logger.debug(f"[CACHE] Error fetching track history from Redis: {exc}")

        # In-memory fallback
        with self._fallback_lock:
            zset = self._fallback_zsets.get(key, [])
            # Return reversed (most recent first)
            result = []
            for _, raw_item in reversed(zset[-limit:]):
                try:
                    result.append(json.loads(raw_item))
                except Exception:
                    pass
            return result

    # =========================================================================
    # L2 Distributed Cache: Atomic Job Progress Tracking
    # =========================================================================

    async def set_job_progress(self, job_id: str, progress_pct: int, ttl: int = 3600) -> None:
        """
        Store background video analysis progress percentage with atomic updates.
        (SET job:{id}:progress <pct> EX 3600)
        """
        key = f"job:{job_id}:progress"
        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                await redis_client.set(key, str(progress_pct), ex=ttl)
                return
            except Exception as exc:
                logger.debug(f"[CACHE] Error setting job progress in Redis: {exc}")

        # In-memory fallback
        with self._fallback_lock:
            self._fallback_strings[key] = (str(progress_pct), time.time() + ttl)

    async def get_job_progress(self, job_id: str) -> Optional[int]:
        """
        Retrieve background video analysis progress percentage atomically.
        """
        key = f"job:{job_id}:progress"
        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                val = await redis_client.get(key)
                if val is not None:
                    return int(val)
            except Exception as exc:
                logger.debug(f"[CACHE] Error getting job progress from Redis: {exc}")

        # In-memory fallback
        with self._fallback_lock:
            item = self._fallback_strings.get(key)
            if item:
                val, expire_at = item
                if time.time() < expire_at:
                    return int(val)
                else:
                    self._fallback_strings.pop(key, None)
        return None

    # =========================================================================
    # Cache Invalidation Protocols (Write-Through & Pub/Sub Invalidation)
    # =========================================================================

    async def invalidate_user(self, user_id: str) -> None:
        """
        Execute Write-Through & Pub/Sub Invalidation for a user record:
        1. Immediately evicts user from local L1 process cache.
        2. Deletes key 'user:{user_id}' from Redis L2 distributed cache.
        3. Publishes invalidation notice to 'cache:invalidate:users:{user_id}'
           and broadcast channel 'cache:invalidate:users' to purge L1 caches across all pods.
        """
        # 1. Clear local L1 cache
        self.invalidate_user_l1(user_id)

        # 2. Clear Redis L2 & publish invalidation event
        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                pipe = redis_client.pipeline()
                pipe.delete(f"user:{user_id}")
                pipe.publish(f"cache:invalidate:users:{user_id}", user_id)
                pipe.publish("cache:invalidate:users", user_id)
                await pipe.execute()
                logger.info(f"[CACHE INVALIDATION] Evicted user {user_id} and broadcast Pub/Sub invalidation.")
            except Exception as exc:
                logger.debug(f"[CACHE] Failed to publish user cache invalidation: {exc}")

    async def invalidate_cctv(self, camera_id: str) -> None:
        """
        Invalidate CCTV camera metrics and track history.
        """
        key_metrics = f"cctv:{camera_id}:metrics"
        key_history = f"cctv:{camera_id}:track_history"
        with self._fallback_lock:
            self._fallback_hashes.pop(key_metrics, None)
            self._fallback_zsets.pop(key_history, None)

        redis_client = await self.get_redis()
        if redis_client is not None:
            try:
                await redis_client.delete(key_metrics, key_history)
            except Exception as exc:
                logger.debug(f"[CACHE] Failed to invalidate CCTV cache: {exc}")

    # =========================================================================
    # Pub/Sub Listener Background Task for Cross-Pod L1 Invalidation
    # =========================================================================

    async def start_pubsub_listener(self) -> None:
        """
        Start the background Redis Pub/Sub listener that receives cross-pod cache invalidation notices.
        """
        if self._pubsub_running:
            return

        self._pubsub_running = True
        self._pubsub_task = asyncio.create_task(self._run_pubsub_listener())

    async def stop_pubsub_listener(self) -> None:
        """
        Cleanly stop the Pub/Sub listener background task during server shutdown.
        """
        self._pubsub_running = False
        if self._pubsub_task and not self._pubsub_task.done():
            self._pubsub_task.cancel()
            try:
                await self._pubsub_task
            except asyncio.CancelledError:
                pass

    async def _run_pubsub_listener(self) -> None:
        """
        Internal loop listening for cache invalidation events published by other API pods.
        """
        while self._pubsub_running:
            try:
                redis_client = await self.get_redis()
                if redis_client is None:
                    await asyncio.sleep(5.0)
                    continue

                pubsub = redis_client.pubsub()
                await pubsub.subscribe("cache:invalidate:users")
                logger.info("[CACHE PUBSUB] Subscribed to 'cache:invalidate:users' channel for L1 sync.")

                while self._pubsub_running:
                    try:
                        message = await pubsub.get_message(ignore_subscribe_messages=True, timeout=2.0)
                        if message and message.get("type") == "message":
                            evicted_user_id = message.get("data")
                            if evicted_user_id:
                                self.invalidate_user_l1(str(evicted_user_id))
                                logger.debug(f"[CACHE PUBSUB] Evicted user {evicted_user_id} from local L1 cache.")
                    except asyncio.CancelledError:
                        raise
                    except Exception as err:
                        logger.debug(f"[CACHE PUBSUB] Read error: {err}")
                        break

                await pubsub.unsubscribe("cache:invalidate:users")
                await pubsub.close()
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.debug(f"[CACHE PUBSUB] Connection dropped: {exc}. Reconnecting in 5s...")
                await asyncio.sleep(5.0)


# Global singleton cache coordinator
cache_manager = CacheManager()
