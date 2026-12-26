'use client';

import { useState } from 'react';
import { Code2, MousePointer2, Sparkles, X } from 'lucide-react';
import { isStudioStyleValueValid } from '../model';
import type { StudioSelection, StudioStyleProperty, StudioStyleValues } from '../types';

interface StudioInspectorProps {
  selection: StudioSelection | null;
  onTextSave: (id: string, text: string) => boolean;
  onStylesSave: (id: string, styles: Partial<StudioStyleValues>) => boolean;
  onAskAI: (selection: StudioSelection) => void;
  onEditCode: () => void;
  onClose: () => void;
  idPrefix?: string;
}

const styleFields: Array<{ key: StudioStyleProperty; label: string; placeholder: string }> = [
  { key: 'color', label: 'Text color', placeholder: '#26332e or rgb(38, 51, 46)' },
  { key: 'backgroundColor', label: 'Background', placeholder: 'transparent or #f5f2eb' },
  { key: 'fontSize', label: 'Font size', placeholder: '16px or 1rem' },
  { key: 'padding', label: 'Padding', placeholder: '24px' },
  { key: 'borderRadius', label: 'Corner radius', placeholder: '12px' },
];

function InspectorEditor({ selection, ...props }: StudioInspectorProps & { selection: StudioSelection }) {
  const [text, setText] = useState(selection.text);
  const [styles, setStyles] = useState<StudioStyleValues>({ ...selection.styles });
  const [dirtyStyles, setDirtyStyles] = useState<Partial<StudioStyleValues>>({});
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const idPrefix = props.idPrefix ?? 'studio';

  const saveText = () => {
    setError('');
    setMessage('');
    if (!props.onTextSave(selection.id, text)) {
      setError('This element cannot be edited as plain text. Try Code mode.');
      return;
    }
    setMessage('Text updated. Undo is available.');
  };

  const updateStyle = (key: StudioStyleProperty, value: string) => {
    setStyles((current) => ({ ...current, [key]: value }));
    setDirtyStyles((current) => ({ ...current, [key]: value }));
  };

  const saveStyles = () => {
    setError('');
    setMessage('');
    const changed = Object.keys(dirtyStyles) as StudioStyleProperty[];
    if (changed.length === 0) {
      setError('Change an appearance field before applying.');
      return;
    }
    const invalid = styleFields.find(({ key }) => changed.includes(key) && !isStudioStyleValueValid(key, styles[key]));
    if (invalid || (changed.includes('textAlign') && !isStudioStyleValueValid('textAlign', styles.textAlign))) {
      setError(`Check ${invalid?.label ?? 'alignment'}: use a valid CSS value.`);
      return;
    }
    if (!props.onStylesSave(selection.id, dirtyStyles)) {
      setError('This element could not be updated. Try Code mode.');
      return;
    }
    setMessage('Appearance updated. Undo is available.');
  };

  return (
    <div className="studio-inspector-editor">
      <div className="studio-selection-summary">
        <span className="studio-selection-tag">&lt;{selection.tag}&gt;</span>
        <span>{selection.id}</span>
      </div>
      <section className="studio-inspector-section">
        <div className="studio-inspector-section-title">
          <h3>Content</h3>
          <button type="button" className="studio-text-button" onClick={props.onEditCode}>
            <Code2 aria-hidden="true" /> Edit code
          </button>
        </div>
        <label className="studio-field-label" htmlFor={`${idPrefix}-element-text`}>Element text</label>
        <textarea
          id={`${idPrefix}-element-text`}
          className="studio-text-input"
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={4}
        />
        {selection.hasMarkup && <p className="studio-field-error">This element contains nested markup. Use Edit code to preserve its structure.</p>}
        <button type="button" className="studio-button studio-button-secondary studio-full-width" onClick={saveText} disabled={selection.hasMarkup}>
          Update text
        </button>
      </section>
      <section className="studio-inspector-section">
        <div className="studio-inspector-section-title"><h3>Appearance</h3><span>CSS</span></div>
        <div className="studio-style-grid">
          {styleFields.map(({ key, label, placeholder }) => (
            <label className="studio-field-label" key={key}>
              {label}
              <input
                className="studio-text-input"
                value={styles[key]}
                placeholder={placeholder}
                onChange={(event) => updateStyle(key, event.target.value)}
              />
            </label>
          ))}
          <label className="studio-field-label">
            Alignment
            <select
              className="studio-text-input"
              value={styles.textAlign}
              onChange={(event) => updateStyle('textAlign', event.target.value)}
            >
              {['left', 'center', 'right', 'justify', 'start', 'end'].map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
        </div>
        <button type="button" className="studio-button studio-button-primary studio-full-width" onClick={saveStyles} disabled={Object.keys(dirtyStyles).length === 0}>
          Apply appearance
        </button>
      </section>
      {error && <p className="studio-field-error" role="alert">{error}</p>}
      {message && <p className="studio-field-success" role="status">{message}</p>}
      <button type="button" className="studio-button studio-button-ghost studio-full-width" onClick={() => props.onAskAI(selection)}>
        <Sparkles aria-hidden="true" /> Ask AI about this element
      </button>
    </div>
  );
}

export function StudioInspector(props: StudioInspectorProps) {
  const { selection, onClose } = props;
  return (
    <aside className="studio-inspector" aria-label="Visual inspector">
      <header className="studio-panel-header">
        <div><MousePointer2 aria-hidden="true" /><span>Inspector</span></div>
        <button type="button" className="studio-icon-button studio-icon-button-small" aria-label="Close inspector" onClick={onClose}>
          <X aria-hidden="true" />
        </button>
      </header>
      {selection ? (
        <InspectorEditor key={`${selection.id}:${selection.text}:${JSON.stringify(selection.styles)}`} {...props} selection={selection} />
      ) : (
        <div className="studio-inspector-empty">
          <MousePointer2 aria-hidden="true" />
          <h3>Select an element</h3>
          <p>Choose Visual Edit, then click any element in the preview to edit its content and appearance.</p>
        </div>
      )}
    </aside>
  );
}
