import { useEffect, useRef, useState } from 'react';
import { Markdown } from './Markdown';

export interface Step {
  id: string;
  kind: 'status' | 'tool';
  text: string;
  tool?: string;
  server?: 'mcp' | 'ui';
  ok?: boolean;
  summary?: string;
  durationMs?: number;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'agent';
  text: string;
  steps: Step[];
  pending?: boolean;
  error?: string;
  contextNote?: string;
}

const EXAMPLES = [
  'מצא לי שלוש חלופות אפשריות להקמת גן ילדים חדש.',
  'Show me all schools',
  'How many schools are in this neighborhood?',
  'Show parcels within 500m of schools',
  'Zoom to the results',
  'מה יש באזור שאני מסתכל עליו?',
];

interface Props {
  messages: ChatMessage[];
  busy: boolean;
  onSend(text: string): void;
  contextChips: string[];
}

function StepList({ steps, pending }: { steps: Step[]; pending?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!steps.length) return null;
  const tools = steps.filter((s) => s.kind === 'tool');
  const lastStatus = [...steps].reverse().find((s) => s.kind === 'status');
  return (
    <div className="steps">
      {pending && lastStatus && (
        <div className="step-live">
          <span className="spinner" /> {lastStatus.text}
        </div>
      )}
      <button className="link" onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} {tools.length} tool call{tools.length === 1 ? '' : 's'}
      </button>
      {open && (
        <ol className="tool-log">
          {tools.map((s) => (
            <li key={s.id} className={s.ok === false ? 'err' : ''}>
              <code className={`badge ${s.server}`}>{s.server === 'ui' ? 'map' : 'mcp'}</code> <code>{s.tool}</code>
              {s.summary && <span className="muted"> → {s.summary}</span>}
              {s.durationMs !== undefined && <span className="muted"> · {s.durationMs} ms</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function ChatPanel({ messages, busy, onSend, contextChips }: Props) {
  const [text, setText] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  const submit = (value = text) => {
    const v = value.trim();
    if (!v || busy) return;
    onSend(v);
    setText('');
  };

  return (
    <div className="chat">
      <div className="chat-scroll" ref={scroller}>
        {messages.length === 0 && (
          <div className="empty">
            <p>
              Ask the GIS agent in natural language. It discovers the available layers, runs PostGIS analysis through MCP tools, and puts the results on the map.
            </p>
            <div className="examples">
              {EXAMPLES.map((e) => (
                <button key={e} dir="auto" onClick={() => submit(e)} disabled={busy}>
                  {e}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            {m.role === 'agent' && <StepList steps={m.steps} pending={m.pending} />}
            {m.text && (
              <div className="bubble" dir="auto">
                {m.role === 'agent' ? <Markdown text={m.text} /> : m.text}
              </div>
            )}
            {m.contextNote && <div className="ctx-note">{m.contextNote}</div>}
            {m.error && <div className="bubble error">⚠ {m.error}</div>}
          </div>
        ))}
      </div>
      {contextChips.length > 0 && (
        <div className="chips">
          {contextChips.map((c) => (
            <span key={c} className="chip">
              {c}
            </span>
          ))}
        </div>
      )}
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <textarea
          dir="auto"
          value={text}
          placeholder="Ask about the map… e.g. מצא לי 3 אזורים מתאימים לגן ילדים"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          rows={2}
        />
        <button type="submit" disabled={busy || !text.trim()}>
          {busy ? '…' : 'Send'}
        </button>
      </form>
    </div>
  );
}
