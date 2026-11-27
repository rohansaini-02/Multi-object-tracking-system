"""
Authentication & User API Pydantic Schemas (FastAPI Data Transfer Objects).

Defines validation models for user registration, login credentials, JWT bearer tokens,
and authenticated user profile responses across the HTTP presentation layer.
"""

from datetime import datetime
from typing import Any, Dict, Optional
from pydantic import BaseModel, ConfigDict, EmailStr, Field


class UserCreate(BaseModel):
    """
    Validation schema for new user registration requests.

    Attributes:
        email: Valid email address string (lowercased automatically by service layer).
        password: Plain text password candidate (min 8 characters).
        full_name: Optional human-readable full display name.
    """

    email: EmailStr = Field(..., description="User's email address.")
    password: str = Field(..., min_length=8, description="User password (minimum 8 characters).")
    full_name: Optional[str] = Field(None, description="Optional full name of the user.")


class UserLogin(BaseModel):
    """
    Validation schema for JSON-based user login requests.

    Attributes:
        email: Registered user email address.
        password: Candidate plain text password for verification.
    """

    email: EmailStr = Field(..., description="Registered email address.")
    password: str = Field(..., description="Plain text password candidate.")


class Token(BaseModel):
    """
    OAuth2 compatible bearer token payload schema returned upon successful login.

    Attributes:
        access_token: Encoded JWT string containing user subject and expiration claim.
        token_type: Token scheme identifier (defaults to 'bearer').
    """

    access_token: str = Field(..., description="Signed JWT access token string.")
    token_type: str = Field("bearer", description="Token protocol type (Bearer).")


class UserResponse(BaseModel):
    """
    Public user profile response DTO.

    Excludes sensitive fields (such as password hashes) to guarantee zero leakage.

    Attributes:
        id: Unique UUID string identifying the user.
        email: Registered email address.
        full_name: Display name or None.
        is_active: Flag indicating whether account is active.
        auth_provider: Authentication provider ('local' or 'google').
        avatar_url: Profile avatar URL (if provided by OAuth).
    """

    id: str = Field(..., description="Unique UUID identifier for the user.")
    email: EmailStr = Field(..., description="Registered email address.")
    full_name: Optional[str] = Field(None, description="User's full display name.")
    is_active: bool = Field(True, description="Account active status flag.")
    auth_provider: Optional[str] = Field("local", description="Account provider type.")
    avatar_url: Optional[str] = Field(None, description="User profile picture URL.")
    preferences: Optional[Dict[str, Any]] = Field(default_factory=dict, description="Saved user preferences.")
    created_at: Optional[datetime] = Field(None, description="Account creation timestamp.")

    model_config = ConfigDict(from_attributes=True)


class ProfileUpdateRequest(BaseModel):
    """Payload for updating authenticated user's profile information."""
    full_name: Optional[str] = Field(None, max_length=120)


class PreferencesUpdateRequest(BaseModel):
    """Payload for persisting MOT tracking defaults and notification preferences."""
    email_alerts_enabled: Optional[bool] = None
    default_conf_threshold: Optional[float] = Field(None, ge=0.05, le=0.95)
    default_max_cosine_distance: Optional[float] = Field(None, ge=0.05, le=0.95)
    default_target_preset: Optional[str] = Field(None, max_length=40)


class UserSessionResponse(BaseModel):
    """Active login session metadata for device management."""
    id: str
    device_name: str
    browser: str
    ip_address: str
    created_at: datetime
    last_active_at: datetime
    is_current: bool = False


class DeleteAccountRequest(BaseModel):
    """Payload for permanent account deletion."""
    password: Optional[str] = Field(None, description="Current password confirmation for local accounts.")


class GoogleLoginRequest(BaseModel):
    """Payload sent by client when authenticating with Google ID Token."""
    credential: str = Field(..., description="Google ID Token JWT string returned by Google Identity Services.")
    client_id: Optional[str] = Field(None, description="Google OAuth Client ID.")


class PasswordChangeRequest(BaseModel):
    """Payload for authenticated user updating their password."""
    current_password: str = Field(..., description="Current password for verification.")
    new_password: str = Field(..., min_length=8, description="New password candidate (min 8 characters).")


class PasswordResetRequest(BaseModel):
    """Payload for initiating a password reset procedure."""
    email: EmailStr = Field(..., description="Registered user email address.")


class PasswordResetConfirmRequest(BaseModel):
    """Payload for completing password reset with cryptographic token."""
    token: str = Field(..., description="Cryptographically signed password reset token.")
    new_password: str = Field(..., min_length=8, description="New password candidate (min 8 characters).")


class MessageResponse(BaseModel):
    """Generic status and message response payload."""
    message: str = Field(..., description="Human-readable outcome or status message.")
    access_token: Optional[str] = Field(None, description="Optional refreshed JWT token when session version bumps.")
    token_type: Optional[str] = Field(None, description="Optional token type ('bearer').")

