"""
Email Service (Backend Application Service Tier).

Dispatches transactional security and password recovery emails via the Resend API
over secure HTTPS REST protocols (Port 443). Eliminates SMTP port blocking issues
and guarantees high inbox deliverability with SPF, DKIM, and DMARC alignment.
"""

from typing import Dict, Any, Optional
import logging
import httpx
from backend.app.core.config import settings

logger = logging.getLogger(__name__)


def build_password_reset_email_html(
    reset_url: str,
    user_email: str,
    expiry_minutes: int = 15,
) -> str:
    """
    Generate responsive enterprise-grade HTML email template for Multi-Object Tracking System (MOTS).
    Features modern SaaS aesthetics, high contrast, clean typography, and security disclosures.
    """
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <title>Reset Your Multi-Object Tracking System (MOTS) Password</title>
</head>
<body style="margin: 0; padding: 0; background-color: #F8FAFC; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; color: #1E293B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #F8FAFC; padding: 40px 16px;">
    <tr>
      <td align="center">
        <!-- Main Card Container -->
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width: 580px; background-color: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 20px rgba(0, 0, 0, 0.05);">
          
          <!-- Brand Header -->
          <tr>
            <td style="padding: 32px 40px 24px 40px; border-bottom: 1px solid #F1F5F9;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="vertical-align: middle;">
                    <table role="presentation" cellspacing="0" cellpadding="0">
                      <tr>
                        <!-- Brand Icon Shield / Tracker -->
                        <td style="width: 40px; height: 40px; background: linear-gradient(135deg, #0284C7 0%, #0369A1 100%); border-radius: 8px; text-align: center; vertical-align: middle;">
                          <span style="font-size: 20px; line-height: 40px; color: #FFFFFF;">🎯</span>
                        </td>
                        <td style="padding-left: 14px; vertical-align: middle;">
                          <div style="font-size: 15px; font-weight: 800; letter-spacing: 0.04em; color: #0F172A; text-transform: uppercase;">
                            Multi-Object Tracking System (MOTS)
                          </div>
                          <div style="font-size: 11px; font-weight: 500; color: #64748B; margin-top: 2px;">
                            AI-Powered Real-Time Object Detection &amp; Tracking Platform
                          </div>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Email Body -->
          <tr>
            <td style="padding: 36px 40px 32px 40px;">
              <h1 style="margin: 0 0 16px 0; font-size: 22px; font-weight: 700; color: #0F172A; line-height: 1.3;">
                Reset Your Password
              </h1>
              
              <p style="margin: 0 0 16px 0; font-size: 15px; line-height: 24px; color: #334155;">
                Hello,
              </p>
              
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 24px; color: #334155;">
                We received a request to reset the password for your <strong>Multi-Object Tracking System (MOTS)</strong> account associated with <strong style="color: #0284C7;">{user_email}</strong>. Click the button below to set a new password:
              </p>

              <!-- Primary Action CTA Button -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin: 28px 0;">
                <tr>
                  <td align="center">
                    <a href="{reset_url}" target="_blank" style="display: inline-block; background-color: #0284C7; color: #FFFFFF; font-size: 15px; font-weight: 600; text-decoration: none; padding: 14px 36px; border-radius: 8px; letter-spacing: 0.02em; box-shadow: 0 4px 12px rgba(2, 132, 199, 0.3); text-align: center;">
                      Reset Password
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Security Information Notice Box -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #F0F9FF; border: 1px solid #BAE6FD; border-radius: 8px; margin: 0 0 24px 0;">
                <tr>
                  <td style="padding: 14px 18px;">
                    <table role="presentation" cellspacing="0" cellpadding="0" width="100%">
                      <tr>
                        <td style="width: 22px; vertical-align: top; font-size: 16px;">⏱️</td>
                        <td style="padding-left: 8px; vertical-align: top; font-size: 13px; line-height: 20px; color: #0369A1;">
                          <strong>Security Information:</strong> This password reset link is valid for <strong>{expiry_minutes} minutes</strong> and can only be used once. For your protection, expired links cannot be reused.
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <!-- Fallback Link Section -->
              <p style="margin: 0 0 8px 0; font-size: 13px; line-height: 20px; color: #64748B;">
                If you are having trouble with the button, copy and paste the following link directly into your web browser:
              </p>
              
              <div style="background-color: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 6px; padding: 12px 14px; margin: 0 0 24px 0;">
                <a href="{reset_url}" style="font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 12px; line-height: 18px; color: #0284C7; text-decoration: underline; word-break: break-all;">{reset_url}</a>
              </div>

              <!-- Security Notice / Anti-Phishing Advisory -->
              <div style="background-color: #F8FAFC; border-left: 3px solid #94A3B8; padding: 12px 16px; margin: 0 0 8px 0; border-radius: 0 6px 6px 0;">
                <p style="margin: 0; font-size: 13px; line-height: 20px; color: #475569;">
                  🛡️ <strong>Security Notice:</strong> If you did not request a password reset, you can safely ignore this email and your account will remain unaffected. Your current password remains secure.
                </p>
              </div>

            </td>
          </tr>

          <!-- Enterprise Footer -->
          <tr>
            <td style="padding: 24px 40px 32px 40px; background-color: #FAFAFA; border-top: 1px solid #F1F5F9; text-align: center;">
              <p style="margin: 0 0 6px 0; font-size: 13px; font-weight: 700; color: #334155;">
                Multi-Object Tracking System (MOTS)
              </p>
              <p style="margin: 0 0 10px 0; font-size: 12px; line-height: 18px; color: #64748B;">
                Real-Time Multi-Object Detection &amp; DeepSORT Tracking Platform<br />
                Need assistance? Contact our support team at <a href="mailto:support@mot-system.ai" style="color: #0284C7; text-decoration: underline;">support@mot-system.ai</a>
              </p>
              <p style="margin: 0; font-size: 11px; color: #94A3B8;">
                © 2026 Multi-Object Tracking System (MOTS). All rights reserved. • Automated security transmission
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>"""


class EmailService:
    """
    Transactional email service sending messages via Resend HTTPS REST API.
    """

    def __init__(self, api_key: Optional[str] = None):
        self.api_key = api_key or settings.RESEND_API_KEY
        self.from_email = settings.EMAILS_FROM_EMAIL
        self.from_name = settings.EMAILS_FROM_NAME or "Multi-Object Tracking System (MOTS)"

    async def send_password_reset_email(
        self,
        to_email: str,
        token: str,
    ) -> Dict[str, Any]:
        """
        Send a password reset email with cryptographic token link.

        Args:
            to_email: Target recipient email address
            token: Cryptographically signed single-use reset token

        Returns:
            Dict containing dispatch status, provider message ID, and status message.
        """
        base_url = settings.FRONTEND_BASE_URL.rstrip("/")
        reset_url = f"{base_url}/?mode=reset_confirm&token={token}"
        expiry = settings.RESET_PASSWORD_EXPIRE_MINUTES

        html_content = build_password_reset_email_html(
            reset_url=reset_url,
            user_email=to_email,
            expiry_minutes=expiry,
        )

        from_header = f"{self.from_name} <{self.from_email}>"
        subject = "Reset Your Multi-Object Tracking System (MOTS) Password"

        # Log for local development convenience
        logger.info(
            f"[EmailService] Preparing reset dispatch for {to_email}. "
            f"Reset URL: {reset_url}"
        )
        print(f"\n[EMAIL DISPATCH] Password reset link for {to_email}:\n  --> {reset_url}\n")

        if not self.api_key or self.api_key.startswith("re_your_"):
            logger.warning("[EmailService] No valid Resend API key configured. Skipped live dispatch.")
            return {
                "success": True,
                "dispatched": False,
                "provider": "mock",
                "message": "API key not configured; reset link logged to console.",
                "reset_url": reset_url,
            }

        # Dispatch via Resend REST API
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                res = await client.post(
                    "https://api.resend.com/emails",
                    headers={
                        "Authorization": f"Bearer {self.api_key}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "from": from_header,
                        "to": [to_email],
                        "subject": subject,
                        "html": html_content,
                    },
                )

                if res.status_code in (200, 201):
                    raw_data = res.json()
                    data = await raw_data if hasattr(raw_data, "__await__") else raw_data
                    msg_id = data.get("id") if isinstance(data, dict) else str(data)
                    logger.info(f"[EmailService] Successfully dispatched email via Resend: ID={msg_id}")
                    return {
                        "success": True,
                        "dispatched": True,
                        "provider": "resend",
                        "id": msg_id,
                        "message": "Password reset instructions dispatched successfully.",
                    }
                else:
                    error_data = res.json() if res.headers.get("content-type", "").startswith("application/json") else {"message": res.text}
                    err_msg = error_data.get("message", res.text)
                    logger.error(f"[EmailService] Resend API error ({res.status_code}): {err_msg}")
                    return {
                        "success": False,
                        "dispatched": False,
                        "provider": "resend",
                        "status_code": res.status_code,
                        "error": err_msg,
                        "message": f"Resend API error: {err_msg}",
                        "reset_url": reset_url,  # Returned for testing/debugging
                    }

        except Exception as e:
            logger.exception(f"[EmailService] Connection failed during Resend dispatch: {e}")
            return {
                "success": False,
                "dispatched": False,
                "provider": "resend",
                "error": str(e),
                "message": f"Failed to connect to email provider: {e}",
                "reset_url": reset_url,
            }

    async def send_storage_limit_warning_email(
        self,
        to_email: str,
        used_gb: float,
        limit_gb: float = 10.0,
        object_count: int = 0,
    ) -> Dict[str, Any]:
        """
        Dispatch a cloud storage free-tier threshold warning email when stored data
        reaches or exceeds 9.0 GB.
        """
        subject = f"⚠️ MOTS Cloud Storage Alert: {used_gb:.2f} GB / {limit_gb:.0f} GB Used"
        from_header = f"{self.from_name} <{self.from_email}>"
        pct = min(100.0, (used_gb / limit_gb) * 100.0) if limit_gb > 0 else 100.0

        html_content = f"""<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Cloud Storage Limit Warning</title></head>
<body style="margin:0;padding:0;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1E293B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:36px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="padding:24px 32px;background:#0F172A;color:#FFFFFF;">
              <div style="font-size:13px;font-weight:700;letter-spacing:0.06em;color:#38BDF8;text-transform:uppercase;">Multi-Object Tracking System (MOTS)</div>
              <h1 style="margin:6px 0 0 0;font-size:20px;font-weight:700;">Cloudflare R2 Storage Warning</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;">
              <div style="padding:16px;background:#FFFBEB;border:1px solid #FDE68A;border-radius:8px;color:#92400E;font-size:15px;line-height:1.5;margin-bottom:20px;">
                <strong>Heads up:</strong> Your cloud storage is almost reaching its free-tier limit. You are currently using <strong>{used_gb:.2f} GB</strong>. Please consider managing your storage or upgrading your plan.
              </div>
              <p style="margin:0 0 12px 0;font-size:14px;color:#475569;">
                <strong>Bucket Usage:</strong> {used_gb:.2f} GB of {limit_gb:.0f} GB ({pct:.1f}%)<br>
                <strong>Stored Objects:</strong> {object_count} files
              </p>
              <p style="margin:16px 0 0 0;font-size:13px;color:#64748B;">
                You can free up space anytime by deleting older videos in the MOTS Job History / Upload page.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>"""

        is_valid_key = self.api_key and not self.api_key.startswith("re_your_")
        if not is_valid_key:
            logger.warning(
                "[EmailService] Storage warning triggered (%.2f GB / %.0f GB) for %s; Resend API key not configured.",
                used_gb,
                limit_gb,
                to_email,
            )
            return {
                "success": True,
                "dispatched": False,
                "provider": "mock",
                "message": "API key not configured; storage warning logged.",
            }

        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                res = await client.post(
                    "https://api.resend.com/emails",
                    headers={
                        "Authorization": f"Bearer {self.api_key}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "from": from_header,
                        "to": [to_email],
                        "subject": subject,
                        "html": html_content,
                    },
                )
                return {
                    "success": res.status_code in (200, 201),
                    "dispatched": res.status_code in (200, 201),
                    "provider": "resend",
                    "status_code": res.status_code,
                }
        except Exception as exc:
            logger.warning("[EmailService] Storage alert email failed: %s", exc)
            return {"success": False, "dispatched": False, "error": str(exc)}
