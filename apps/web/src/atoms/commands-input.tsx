import { useState, type KeyboardEvent } from 'react';
import { hostCommands, type ComposerCommand, type ComposerCommandHost } from './commands-host.ts';

/** Plain-text hosts share the same explicit host actions; selecting never sends text. */
export function CommandsInput({ id, text, onText, disabled, host, extra = [], onError }: {
  id: string; text: string; onText: (text: string) => void; disabled: boolean;
  host: ComposerCommandHost; extra?: readonly ComposerCommand[]; onError: (error: string) => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);
  const [composing, setComposing] = useState(false);
  const match = /^\/([\w-]*)$/.exec(text);
  const commands = !dismissed && match ? [...hostCommands(host), ...extra].filter(command => command.name.startsWith(match[1]!.toLowerCase())) : [];
  const pick = (command: ComposerCommand) => {
    if (command.disabled) return;
    setDismissed(true);
    void command.run().then(() => { onText(''); onError(''); }, error => onError(error instanceof Error ? error.message : String(error)));
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing || event.nativeEvent.isComposing || event.keyCode === 229 || !commands.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setActive(i => (i + (event.key === 'ArrowDown' ? 1 : -1) + commands.length) % commands.length); }
    else if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); const command = commands[Math.min(active, commands.length - 1)]; if (command) pick(command); }
    else if (event.key === 'Escape') { event.preventDefault(); setDismissed(true); }
  };
  return <div className="relative">
    {commands.length ? <ul role="listbox" aria-label="命令" className="absolute bottom-full left-0 z-20 mb-1 w-full rounded-lg border border-hair bg-panel p-1 shadow-lg">{commands.map((command, index) => <li role="option" aria-selected={active === index} key={`${command.source}:${command.name}`}><button type="button" disabled={command.disabled} onMouseDown={event => event.preventDefault()} onClick={() => pick(command)} className={`flex min-h-11 w-full items-center gap-2 rounded-control px-2 text-left text-sub disabled:opacity-50 ${active === index ? 'bg-selected' : 'hover:bg-hover'}`}><span className="font-mono">/{command.name}</span><span className="ml-auto text-meta text-secondary">{command.source} · {command.hint}</span></button></li>)}</ul> : null}
    <textarea id={id} maxLength={32000} className="min-h-20 w-full resize-y bg-transparent text-body text-primary outline-none" placeholder="继续这段对话…" value={text} disabled={disabled} onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onKeyDown={onKey} onChange={event => { setDismissed(false); setActive(0); onText(event.target.value); }} />
  </div>;
}
