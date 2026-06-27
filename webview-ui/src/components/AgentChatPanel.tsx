import { useEffect, useRef, useState } from 'react';

import { getCharacterSprites } from '../office/sprites/spriteData.js';
import { Direction, type SpriteData } from '../office/types.js';
import { transport } from '../transport/index.js';
import { Button } from './ui/Button.js';

export interface AgentChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  senderId?: number;
  detail?: {
    input?: string;
    output?: string;
  };
}

export interface AgentChatMeta {
  name: string;
  color: string;
  palette: number;
  hueShift: number;
}

interface AgentChatPanelProps {
  selectedAgent: number | null;
  messages: Record<number, AgentChatMessage[]>;
  agentMeta: Record<number, AgentChatMeta>;
}

const FALLBACK_COLORS = [
  'var(--color-accent-bright)',
  'var(--color-status-active)',
  'var(--color-status-success)',
  'var(--color-warning)',
  'var(--color-danger)',
  'var(--color-accent)',
];

export function AgentChatPanel({ selectedAgent, messages, agentMeta }: AgentChatPanelProps) {
  const [draft, setDraft] = useState('');
  const [hoveredDetail, setHoveredDetail] = useState<number | null>(null);
  const [pinnedDetail, setPinnedDetail] = useState<number | null>(null);
  const messageListRef = useRef<HTMLDivElement>(null);

  const send = () => {
    if (selectedAgent === null) return;
    const content = draft.trim();
    if (!content) return;
    transport.send({ type: 'sendAgentMessage', id: selectedAgent, content });
    setDraft('');
  };

  const list = selectedAgent === null ? [] : (messages[selectedAgent] ?? []);
  const activeDetailIndex = pinnedDetail ?? hoveredDetail;
  const activeDetail = activeDetailIndex !== null ? list[activeDetailIndex]?.detail : undefined;

  useEffect(() => {
    const el = messageListRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [list.length, selectedAgent]);

  if (selectedAgent === null) return null;

  return (
    <div className="absolute right-10 top-10 bottom-10 z-20 w-[min(560px,calc(100vw-2.5rem))] max-h-[calc(100vh-5rem)] pixel-panel p-6 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div className="text-sm text-text-muted">Agent #{selectedAgent}</div>
        <div className="text-xs text-accent-bright">OpenRouter</div>
      </div>
      <div ref={messageListRef} className="min-h-0 flex-1 overflow-auto flex flex-col gap-4 pr-2">
        {list.length === 0 ? (
          <div className="text-sm text-text-muted">No messages yet.</div>
        ) : (
          list.map((msg, idx) => {
            const hasDetail = !!(msg.detail?.input || msg.detail?.output);
            const detailIsActive = activeDetailIndex === idx && hasDetail;
            const senderId = msg.senderId ?? selectedAgent;
            const meta = agentMeta[senderId];
            const senderName = meta?.name ?? `Agent #${senderId}`;
            const senderColor =
              meta?.color ?? FALLBACK_COLORS[Math.abs(senderId) % FALLBACK_COLORS.length];
            return (
              <div
                key={idx}
                onMouseEnter={() => {
                  if (hasDetail) setHoveredDetail(idx);
                }}
                onMouseLeave={() => {
                  if (hoveredDetail === idx) setHoveredDetail(null);
                }}
                onClick={() => {
                  if (!hasDetail) return;
                  setPinnedDetail((prev) => (prev === idx ? null : idx));
                }}
                className={`relative text-sm leading-relaxed whitespace-pre-wrap break-words ${
                  msg.role === 'user'
                    ? 'text-accent-bright'
                    : msg.role === 'system'
                      ? 'text-warning'
                      : 'text-text'
                } ${
                  hasDetail ? 'cursor-help border-l-2 border-accent/60 pl-3 hover:bg-white/5' : ''
                }`}
              >
                <div className="mb-2 flex items-center gap-3">
                  <CharacterFace meta={meta} fallbackColor={senderColor} />
                  <div className="min-w-0">
                    <div className="truncate text-xs font-bold" style={{ color: senderColor }}>
                      {msg.role === 'user' ? 'User' : senderName}
                    </div>
                    <div className="uppercase text-2xs text-text-muted">
                      {msg.role}
                      {hasDetail ? ' - detail' : ''}
                    </div>
                  </div>
                </div>
                <div>{msg.content}</div>
                {detailIsActive && activeDetail ? (
                  <div
                    className="fixed right-8 top-24 bottom-24 z-50 w-[min(1120px,calc(100vw-4rem))] overflow-auto border-2 border-accent bg-bg p-8 text-sm text-text shadow-2xl"
                    onMouseEnter={() => setHoveredDetail(idx)}
                  >
                    <div className="mb-6 flex items-center justify-between gap-4">
                      <span className="text-xs uppercase text-accent-bright">
                        {senderName} input / output
                      </span>
                      {pinnedDetail === idx ? (
                        <button
                          type="button"
                          className="text-xs uppercase text-text-muted hover:text-text"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPinnedDetail(null);
                          }}
                        >
                          close
                        </button>
                      ) : null}
                    </div>
                    <DetailBlock label="Input" value={activeDetail.input} />
                    <DetailBlock label="Output" value={activeDetail.output} />
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      <div className="flex gap-3">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              send();
            }
          }}
          className="flex-1 min-h-32 max-h-56 bg-bg text-text border-2 border-border px-4 py-3 text-sm resize-y outline-none"
          placeholder="Message OpenRouter..."
        />
        <Button variant="accent" onClick={send}>
          Send
        </Button>
      </div>
    </div>
  );
}

function DetailBlock({ label, value }: { label: string; value?: string }) {
  return (
    <div className="mb-4 last:mb-0">
      <div className="mb-2 text-xs uppercase text-text-muted">{label}</div>
      <pre className="max-h-[32vh] overflow-auto whitespace-pre-wrap break-words border border-border bg-black/20 p-5 font-mono text-sm leading-relaxed text-text">
        {value?.trim() || '(empty)'}
      </pre>
    </div>
  );
}

function CharacterFace({ meta, fallbackColor }: { meta?: AgentChatMeta; fallbackColor: string }) {
  if (!meta) {
    return (
      <div
        className="h-10 w-10 shrink-0 border-2 border-border"
        style={{ background: fallbackColor }}
      />
    );
  }

  const sprite = getCharacterSprites(meta.palette, meta.hueShift).walk[Direction.DOWN][0];
  const face = cropFace(sprite);

  return (
    <div
      className="shrink-0 overflow-hidden border-2 bg-black/30 p-1"
      style={{ borderColor: meta.color }}
    >
      <SpritePixels sprite={face} scale={2} />
    </div>
  );
}

function cropFace(sprite: SpriteData): SpriteData {
  return sprite.slice(0, 16).map((row) => row.slice(2, 14));
}

function SpritePixels({ sprite, scale }: { sprite: SpriteData; scale: number }) {
  return (
    <div
      className="grid"
      style={{
        gridTemplateColumns: `repeat(${sprite[0]?.length ?? 1}, ${scale}px)`,
        gridAutoRows: `${scale}px`,
      }}
    >
      {sprite.flatMap((row, rowIndex) =>
        row.map((color, colIndex) => (
          <span
            key={`${rowIndex}-${colIndex}`}
            style={{ backgroundColor: color || 'transparent' }}
          />
        )),
      )}
    </div>
  );
}
