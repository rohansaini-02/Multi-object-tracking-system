import { useState, useEffect, useRef } from 'react';
import { renameVideoApi } from '../api/client';

/**
 * Inline editable video filename label.
 * Clicking the pencil icon (or double-clicking the name) turns the label into
 * an input field, persisting changes via PATCH /api/v1/videos/{videoId}.
 */
export default function EditableVideoName({
  videoId,
  name,
  onRenamed,
  color = 'var(--text-primary)',
  fontSize = '0.82rem',
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(name || '');
  const [isSaving, setIsSaving] = useState(false);
  const [err, setErr] = useState(null);
  const inputRef = useRef(null);

  useEffect(() => {
    setDraft(name || '');
  }, [name]);

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  if (!videoId) {
    return (
      <span className="font-mono" style={{ fontSize, color }}>
        {name}
      </span>
    );
  }

  const handleCancel = (e) => {
    if (e) e.stopPropagation();
    setDraft(name || '');
    setErr(null);
    setIsEditing(false);
  };

  const handleSave = async (e) => {
    if (e) e.stopPropagation();
    const trimmed = draft.trim();
    if (!trimmed || trimmed === name) {
      handleCancel();
      return;
    }

    setIsSaving(true);
    setErr(null);
    try {
      const updated = await renameVideoApi(videoId, trimmed);
      setIsEditing(false);
      if (onRenamed) onRenamed(videoId, updated.filename);
    } catch (error) {
      setErr(error.message || 'Rename failed');
    } finally {
      setIsSaving(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSave();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      handleCancel();
    }
  };

  if (isEditing) {
    return (
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, flex: 1 }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
          <input
            ref={inputRef}
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isSaving}
            className="font-mono"
            style={{
              flex: 1,
              minWidth: '140px',
              padding: '3px 8px',
              borderRadius: '4px',
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--accent-cyan)',
              color: 'var(--text-primary)',
              fontSize,
              outline: 'none',
            }}
          />
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving}
            title="Save name"
            style={{
              background: 'rgba(16, 185, 129, 0.15)',
              border: '1px solid rgba(16, 185, 129, 0.45)',
              color: 'var(--accent-emerald)',
              borderRadius: '4px',
              padding: '3px 7px',
              fontSize: '0.7rem',
              fontWeight: 600,
              cursor: isSaving ? 'wait' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
            }}
          >
            Save
          </button>
          <button
            type="button"
            onClick={handleCancel}
            disabled={isSaving}
            title="Cancel"
            style={{
              background: 'rgba(244, 63, 94, 0.12)',
              border: '1px solid rgba(244, 63, 94, 0.35)',
              color: 'var(--accent-rose)',
              borderRadius: '4px',
              padding: '3px 7px',
              fontSize: '0.7rem',
              fontWeight: 600,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
            }}
          >
            Cancel
          </button>
        </div>
        {err && (
          <span className="font-mono" style={{ fontSize: '0.66rem', color: 'var(--accent-rose)' }}>
            {err}
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      style={{ display: 'inline-flex', alignItems: 'center', gap: '7px', minWidth: 0, maxWidth: '100%' }}
    >
      <span
        className="font-mono"
        onDoubleClick={(e) => {
          e.stopPropagation();
          setIsEditing(true);
        }}
        title={`${name} (double-click or click pencil to rename)`}
        style={{
          fontSize,
          color,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {name}
      </span>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setIsEditing(true);
        }}
        title="Rename video"
        aria-label={`Rename ${name}`}
        style={{
          background: 'transparent',
          border: 'none',
          color: 'var(--text-muted)',
          cursor: 'pointer',
          padding: '2px',
          display: 'inline-flex',
          alignItems: 'center',
          flexShrink: 0,
          opacity: 0.75,
          transition: 'color 0.15s ease, opacity 0.15s ease',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.color = 'var(--accent-cyan)';
          e.currentTarget.style.opacity = '1';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.color = 'var(--text-muted)';
          e.currentTarget.style.opacity = '0.75';
        }}
      >
        <span style={{ fontSize: '0.68rem', fontWeight: 500 }}>Edit</span>
      </button>
    </div>
  );
}
