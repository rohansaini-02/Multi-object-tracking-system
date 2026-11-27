import React from 'react';

export default function ConfirmModal({
  isOpen,
  title = 'Confirm Action',
  message = 'Are you sure you want to proceed?',
  confirmText,
  confirmLabel,
  cancelText = 'Cancel',
  isDestructive,
  isDanger,
  isBusy,
  isLoading,
  onConfirm,
  onCancel,
}) {
  if (!isOpen) return null;

  const finalConfirmText = confirmLabel || confirmText || 'Delete';
  const finalIsDestructive = isDanger !== undefined ? isDanger : (isDestructive !== undefined ? isDestructive : true);
  const finalIsBusy = isLoading !== undefined ? isLoading : (isBusy !== undefined ? isBusy : false);

  return (
    <div
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
        padding: '20px',
      }}
      onClick={onCancel}
    >
      <div
        className="glass-card glass-card-elevated"
        style={{
          width: '100%',
          maxWidth: '440px',
          padding: '24px',
          borderRadius: '14px',
          border: finalIsDestructive ? '1px solid rgba(244, 63, 94, 0.45)' : '1px solid var(--border-subtle)',
          boxShadow: '0 24px 50px rgba(0, 0, 0, 0.88), inset 0 1px 0 rgba(255, 255, 255, 0.12)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
          <h3 style={{ fontSize: '1.15rem', fontWeight: 700, color: finalIsDestructive ? 'var(--accent-rose)' : 'var(--text-primary)' }}>
            {title}
          </h3>
        </div>

        <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', lineHeight: 1.5, marginBottom: '24px' }}>
          {message}
        </p>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onCancel}
            disabled={finalIsBusy}
            style={{ padding: '8px 16px' }}
          >
            {cancelText}
          </button>
          <button
            type="button"
            className={`btn btn-sm ${finalIsDestructive ? 'btn-rose' : 'btn-cyan'}`}
            onClick={onConfirm}
            disabled={finalIsBusy}
            style={{
              padding: '8px 18px',
              backgroundColor: finalIsDestructive ? 'var(--accent-rose)' : undefined,
              color: '#fff',
            }}
          >
            {finalIsBusy ? 'Processing...' : finalConfirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

