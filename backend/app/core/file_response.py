"""
Resilient On-Disk File Streaming with HTTP 206 Byte-Range Seeking & L3 Edge CDN Caching.

Implements Pillar 3 of the System Scalability Architecture:
- L3 Edge CDN Caching (Cloudflare / CloudFront / Fastly):
    Static assets, UI bundles, and completed video playback MP4s are cached at globally distributed edge nodes.
    Video streaming endpoints utilize:
    Cache-Control: public, max-age=86400, s-maxage=604800
    Accept-Ranges: bytes
    ETag: "<length>-<mtime>"
    Vary: Accept-Encoding, Range
- HTTP 206 Partial Content / Byte-Range seeking:
    Allows video players (HTML5 video, Safari, Chrome, QuickTime, VLC) to seek and scrub
    through multi-gigabyte video files without downloading the entire file upfront.
- Concurrency & Thread-Safety:
    Dispatches reads to worker threads so large payloads never block the asyncio event loop.
"""

import os
from typing import AsyncIterator, BinaryIO, Optional, Tuple
from urllib.parse import quote

import anyio
from fastapi import HTTPException, Response, status
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask

# Number of bytes written to the socket per chunk while streaming a file (64 KB).
CHUNK_SIZE = 64 * 1024
DEFAULT_CDN_CACHE_CONTROL = "public, max-age=86400, s-maxage=604800"


def _content_disposition(filename: str, inline: bool = False) -> str:
    """
    Build a `Content-Disposition` header value.
    If inline is True, displays in-browser (e.g. video player); if False, triggers file download.
    """
    disposition = "inline" if inline else "attachment"
    quoted = quote(filename)
    if quoted != filename:
        return f"{disposition}; filename*=utf-8''{quoted}"
    return f'{disposition}; filename="{filename}"'


def parse_byte_range(range_header: str, file_size: int) -> Tuple[int, int]:
    """
    Parse RFC 7233 HTTP Range header.
    Examples:
        'bytes=0-499'   -> (0, 499)
        'bytes=500-'    -> (500, file_size - 1)
        'bytes=-200'    -> (file_size - 200, file_size - 1)
    """
    if not range_header or not range_header.startswith("bytes="):
        return 0, max(0, file_size - 1)

    spec = range_header[6:].strip()
    if "-" not in spec:
        return 0, max(0, file_size - 1)

    start_str, end_str = spec.split("-", 1)
    if not start_str and end_str:
        # Suffix range: bytes=-500 means the final 500 bytes
        length = int(end_str)
        start = max(0, file_size - length)
        end = max(0, file_size - 1)
    elif start_str and not end_str:
        # Open-ended: bytes=500-
        start = int(start_str)
        end = max(0, file_size - 1)
    else:
        start = int(start_str)
        end = min(int(end_str), max(0, file_size - 1))

    return start, end


async def _iter_file_chunks(handle: BinaryIO, length: int) -> AsyncIterator[bytes]:
    """
    Yield at most `length` bytes from an already opened binary file handle.
    Reads are dispatched to a worker thread so large files never block the event loop.
    """
    remaining = length
    try:
        while remaining > 0:
            chunk = await anyio.to_thread.run_sync(
                handle.read, min(CHUNK_SIZE, remaining)
            )
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk
    finally:
        handle.close()


def stream_file_response(
    path: str,
    media_type: str,
    filename: str,
    range_header: Optional[str] = None,
    cache_control: str = DEFAULT_CDN_CACHE_CONTROL,
    inline: bool = False,
) -> Response:
    """
    Stream a file from disk with HTTP 206 Partial Content / Byte-Range seeking support
    and L3 Edge CDN caching headers.

    Args:
        path: Absolute path of the file to serve.
        media_type: MIME type advertised for the payload (e.g. 'video/mp4').
        filename: Download name presented to browser.
        range_header: Optional HTTP 'Range' request header from client.
        cache_control: Edge CDN Cache-Control header directive (default: 1 day public, 7 days edge).
        inline: True if meant to be rendered by inline video players, False for attachment downloads.

    Returns:
        StreamingResponse (200 OK or 206 Partial Content).
    """
    handle = open(path, "rb")
    try:
        stat_res = os.fstat(handle.fileno())
        total_length = stat_res.st_size
        mtime = int(stat_res.st_mtime)
    except OSError:
        handle.close()
        raise

    etag = f'"{total_length}-{mtime}"'
    base_headers = {
        "accept-ranges": "bytes",
        "cache-control": cache_control,
        "etag": etag,
        "vary": "Accept-Encoding, Range",
        "content-disposition": _content_disposition(filename, inline=inline),
    }

    # Handle Range Requests (HTTP 206 Partial Content)
    if range_header and range_header.startswith("bytes="):
        try:
            start, end = parse_byte_range(range_header, total_length)
        except Exception:
            handle.close()
            return Response(
                status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
                headers={"Content-Range": f"bytes */{total_length}"},
            )

        if start >= total_length or start > end:
            handle.close()
            return Response(
                status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
                headers={"Content-Range": f"bytes */{total_length}"},
            )

        handle.seek(start)
        content_length = end - start + 1
        headers = dict(base_headers)
        headers["content-range"] = f"bytes {start}-{end}/{total_length}"
        headers["content-length"] = str(content_length)

        return StreamingResponse(
            _iter_file_chunks(handle, content_length),
            status_code=status.HTTP_206_PARTIAL_CONTENT,
            media_type=media_type,
            headers=headers,
            background=BackgroundTask(handle.close),
        )

    # Standard Full Response (HTTP 200 OK)
    headers = dict(base_headers)
    headers["content-length"] = str(total_length)
    return StreamingResponse(
        _iter_file_chunks(handle, total_length),
        status_code=status.HTTP_200_OK,
        media_type=media_type,
        headers=headers,
        background=BackgroundTask(handle.close),
    )
