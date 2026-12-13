import { useCallback, useEffect, useRef, useState } from 'react';
import type { TerminalDescriptor } from '@pi-workspace/protocol';
import { TerminalConnection, type TerminalConnectionStatus, type TerminalStatusDetail } from './terminal-connection.ts';
import { TerminalViewport, type TerminalViewportHandle } from './terminal-view.tsx';

export type TerminalPanelProps = {
  workspaceId: string;
  active: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /**
   * 终端实时通道地址；缺省沿用本机同源 `/api/v1/ws`。
   * 切到远端机器时由调用方传入该机器的代理地址。
   */
  url?: string;
};

/** 本机终端通道地址：与工作区实时通道同源，http->ws、https->wss。 */
export function defaultTerminalUrl(origin?: string): string {
  const base = origin !== undefined && origin.length > 0 ? origin : window.location.origin;
  const url = new URL('/api/v1/ws', base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

/**
 * Workspace Inspector 的多终端面板。
 *
 * 一个工作区使用一个终端 WebSocket；组件在该工作区 Inspector 生命周期内保持挂载，
 * 切换标签只隐藏 xterm 视口，终端与 PTY 保持运行。工作区切换/登出卸载组件时，
 * TerminalConnection 只 detach 输出订阅并关闭 socket。
 */
export function TerminalPanel({ workspaceId, active, onExpandedChange, url }: TerminalPanelProps): React.JSX.Element {
  const [started, setStarted] = useState(false);
  const [connection, setConnection] = useState<TerminalConnection | null>(null);
  const [terminals, setTerminals] = useState<TerminalDescriptor[]>([]);
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [status, setStatus] = useState<TerminalConnectionStatus>('idle');
  const [statusDetail, setStatusDetail] = useState<TerminalStatusDetail | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const connectionRef = useRef<TerminalConnection | null>(null);
  const viewRefs = useRef(new Map<string, TerminalViewportHandle>());
  const pendingOutput = useRef(new Map<string, string[]>());

  useEffect(() => {
    if (active) setStarted(true);
  }, [active]);

  useEffect(() => {
    if (!started) return;
    const next = new TerminalConnection({
      url: url ?? defaultTerminalUrl(),
      workspaceId,
      onStatus: (nextStatus, detail) => {
        setStatus(nextStatus);
        setStatusDetail(detail);
      },
    });
    connectionRef.current = next;
    setConnection(next);
    setError(null);
    let cancelled = false;
    void next.connect().then((items) => {
      if (cancelled) return;
      setTerminals(items);
      setActiveTerminalId((current) => current && items.some((item) => item.terminalId === current)
        ? current
        : items[0]?.terminalId ?? null);
    }).catch((cause: unknown) => {
      if (cancelled) return;
      setError(terminalErrorText(cause));
    });

    return () => {
      cancelled = true;
      connectionRef.current = null;
      next.dispose();
    };
  }, [started, workspaceId, url]);

  const setView = useCallback((terminalId: string, view: TerminalViewportHandle | null) => {
    if (view) {
      viewRefs.current.set(terminalId, view);
      const pending = pendingOutput.current.get(terminalId);
      if (pending) {
        for (const chunk of pending) view.write(chunk);
        pendingOutput.current.delete(terminalId);
      }
    } else {
      viewRefs.current.delete(terminalId);
    }
  }, []);

  const receiveData = useCallback((terminalId: string, data: string) => {
    const view = viewRefs.current.get(terminalId);
    if (view) {
      view.write(data);
      return;
    }
    const pending = pendingOutput.current.get(terminalId) ?? [];
    pending.push(data);
    pendingOutput.current.set(terminalId, pending);
  }, []);

  const handleExit = useCallback((terminalId: string, exitCode: number | null, signal: string | null) => {
    setTerminals((current) => current.map((item) => item.terminalId === terminalId
      ? { ...item, status: 'exited', exitCode, signal }
      : item));
  }, []);

  const handleError = useCallback((cause: unknown) => setError(terminalErrorText(cause)), []);

  const toggleExpanded = useCallback(() => {
    const next = !expanded;
    setExpanded(next);
    onExpandedChange?.(next);
  }, [expanded, onExpandedChange]);

  const createTerminal = useCallback(async () => {
    const current = connectionRef.current;
    if (!current || status !== 'live' || terminals.filter((item) => item.status === 'running').length >= 4) return;
    setBusy(true);
    setError(null);
    try {
      const descriptor = await current.create();
      setTerminals((items) => [...items, descriptor]);
      setActiveTerminalId(descriptor.terminalId);
    } catch (cause) {
      setError(terminalErrorText(cause));
    } finally {
      setBusy(false);
    }
  }, [status, terminals]);

  const closeTerminal = useCallback(async (terminalId: string) => {
    const current = connectionRef.current;
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      await current.close(terminalId);
      const remaining = terminals.filter((item) => item.terminalId !== terminalId);
      setTerminals(remaining);
      setActiveTerminalId((selected) => selected === terminalId ? remaining[0]?.terminalId ?? null : selected);
      viewRefs.current.delete(terminalId);
      pendingOutput.current.delete(terminalId);
    } catch (cause) {
      setError(terminalErrorText(cause));
    } finally {
      setBusy(false);
    }
  }, [terminals]);

  const runningCount = terminals.filter((item) => item.status === 'running').length;
  const statusLabel = connectionStatusText(status, statusDetail);

  return (
    <section className={`terminal-panel${active ? ' is-active' : ''}`} aria-label="终端" data-testid="terminal-panel" hidden={!active}>
      <div className="terminal-panel-head">
        <div className="terminal-panel-title">
          <span className="section-title">终端</span>
          <span className={`terminal-connection-status ${status}`} role="status">{statusLabel}</span>
        </div>
        <div className="terminal-panel-actions">
          <button
            className="btn ghost small terminal-expand"
            type="button"
            aria-pressed={expanded}
            aria-label={expanded ? '收窄终端面板' : '展开终端面板'}
            onClick={toggleExpanded}
          >{expanded ? '收窄' : '展开'}</button>
          <button
            className="btn small"
            type="button"
            data-testid="terminal-create"
            disabled={status !== 'live' || busy || runningCount >= 4}
            onClick={() => void createTerminal()}
          >新建终端</button>
        </div>
      </div>

      {error && <p className="terminal-error" role="alert">{error}</p>}
      {!started && <p className="hint">打开终端分区后连接工作区终端。</p>}
      {started && terminals.length === 0 && status === 'live' && <p className="hint">尚无终端。新建终端会在所选工作区启动 Shell。</p>}

      {terminals.length > 0 && (
        <div className="terminal-tabs" role="group" aria-label="工作区终端">
          {terminals.map((terminal, index) => (
            <div key={terminal.terminalId} className={`terminal-tab${activeTerminalId === terminal.terminalId ? ' current' : ''}`}>
              <button
                type="button"
                aria-pressed={activeTerminalId === terminal.terminalId}
                data-testid={`terminal-tab-${terminal.terminalId}`}
                onClick={() => setActiveTerminalId(terminal.terminalId)}
              >
                <span className={`terminal-tab-state ${terminal.status}`} aria-hidden="true" />
                <span>终端 {index + 1}</span>
              </button>
              <button type="button" aria-label={`关闭终端 ${index + 1}`} onClick={() => void closeTerminal(terminal.terminalId)}>×</button>
            </div>
          ))}
        </div>
      )}

      {terminals.map((terminal) => (
        <TerminalSession
          key={terminal.terminalId}
          connection={connection}
          descriptor={terminal}
          active={active && activeTerminalId === terminal.terminalId}
          setView={setView}
          receiveData={receiveData}
          onExit={handleExit}
          onError={handleError}
        />
      ))}
    </section>
  );
}

type TerminalSessionProps = {
  connection: TerminalConnection | null;
  descriptor: TerminalDescriptor;
  active: boolean;
  setView: (terminalId: string, view: TerminalViewportHandle | null) => void;
  receiveData: (terminalId: string, data: string) => void;
  onExit: (terminalId: string, exitCode: number | null, signal: string | null) => void;
  onError: (error: unknown) => void;
};

function TerminalSession({ connection, descriptor, active, setView, receiveData, onExit, onError }: TerminalSessionProps): React.JSX.Element {
  const [attached, setAttached] = useState(false);
  const terminalId = descriptor.terminalId;
  const viewRef = useRef<TerminalViewportHandle | null>(null);
  const ref = useCallback((view: TerminalViewportHandle | null) => {
    viewRef.current = view;
    setView(terminalId, view);
  }, [setView, terminalId]);

  useEffect(() => {
    if (!connection) return;
    let cancelled = false;
    connection.subscribe(terminalId, {
      onData: ({ data }) => receiveData(terminalId, data),
      onExit: ({ exitCode, signal }) => onExit(terminalId, exitCode, signal),
      onGap: () => viewRef.current?.clear(),
    });
    void connection.attach(terminalId).then((next) => {
      if (cancelled) return;
      onExitIfAlreadyFinished(next, onExit);
      setAttached(true);
    }).catch((cause: unknown) => {
      if (!cancelled) onError(cause);
    });
    return () => { cancelled = true; };
  }, [connection, terminalId, receiveData, onExit, onError]);

  return (
    <div className="terminal-session" hidden={!active}>
      <TerminalViewport
        ref={ref}
        active={active && attached}
        ariaLabel={`终端 ${terminalId.slice(0, 8)}`}
        onInput={(data) => {
          if (connection && attached) void connection.write(terminalId, data).catch(onError);
        }}
        onResize={(cols, rows) => {
          if (connection && attached) void connection.resize(terminalId, cols, rows).catch(onError);
        }}
      />
    </div>
  );
}

function onExitIfAlreadyFinished(descriptor: TerminalDescriptor, onExit: TerminalSessionProps['onExit']): void {
  if (descriptor.status === 'exited') onExit(descriptor.terminalId, descriptor.exitCode, descriptor.signal);
}

function terminalStatusText(status: TerminalConnectionStatus, detail?: TerminalStatusDetail): string {
  if (status === 'live') return '已连接';
  if (status === 'connecting') return '连接中…';
  if (status === 'reconnecting') return `重连中${detail?.attempt ? `（${detail.attempt}）` : ''}…`;
  if (status === 'stopped') return detail?.code === 'UNAUTHORIZED' ? '登录已失效' : '连接已停止';
  return '未连接';
}

function terminalErrorText(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return '终端操作失败';
}

function connectionStatusText(status: TerminalConnectionStatus, detail?: TerminalStatusDetail): string {
  return terminalStatusText(status, detail);
}
