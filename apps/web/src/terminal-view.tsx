/**
 * 终端视口：把 xterm.js 收敛成一个只负责渲染、尺寸与生命周期的组件。
 *
 * 边界：
 * - 输入输出只走 props 回调，这里不直接连 WebSocket。后端 PTY 的 resize 通知不应
 *   再回灌到 `onResize`，否则会形成「xterm 尺寸 → 后端 → xterm 尺寸」的回环。
 * - 非活动面板保持挂载（display:none），切换标签不丢回滚缓冲、选择状态和输出；
 *   隐藏期间不测量尺寸，激活时再 fit。
 */
import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import './terminal-view.css';

/** 终端视口的命令式接口。 */
export type TerminalViewportHandle = {
  /** 写入终端输出，原样交给 xterm，不做换行或转义转换。 */
  write: (data: string) => void;
  /** 清空当前缓冲区与回滚内容。 */
  clear: () => void;
  /** 把键盘焦点移进终端。 */
  focus: () => void;
};

/** 终端视口的属性。 */
export type TerminalViewportProps = {
  /** 是否为当前可见面板；false 时保持挂载但退出布局，并暂停尺寸测量。 */
  active: boolean;
  /** 用户输入（按键、粘贴、IME 提交）回调，交给上层发给 PTY。 */
  onInput: (data: string) => void;
  /** xterm 自身尺寸变化后的行列通知，用于同步后端 PTY。 */
  onResize: (cols: number, rows: number) => void;
  /** 容器的可访问名称，默认「终端」。 */
  ariaLabel?: string;
};

/** 主题 token 缺失时的等宽字体回退，与 styles.css 的 --mono 一致。 */
const MONO_FALLBACK = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace";

/** 深色主题的兜底配色，与 styles.css 的默认 token 一致。 */
const DARK_FALLBACK = { background: '#16181c', foreground: '#e8e9eb', accent: '#6b8afd' } as const;

/** 浅色主题的兜底配色，与 styles.css 的 [data-theme='light'] token 一致。 */
const LIGHT_FALLBACK = { background: '#f7f8fa', foreground: '#1d2025', accent: '#3f63d6' } as const;

/** 终端配色只取应用已有的 CSS 变量，不硬编码主题色。 */
type Palette = {
  background: string;
  foreground: string;
  accent: string;
  fontFamily: string;
};

/**
 * 读取当前主题下的终端配色。
 *
 * token 缺失时按 `color-scheme` / 系统偏好选择深色或浅色兜底，避免浅色页面里
 * 出现一块深色终端。
 */
function readPalette(element: HTMLElement): Palette {
  const styles = window.getComputedStyle(element);
  const scheme = window.getComputedStyle(document.documentElement).colorScheme;
  const prefersLight = window.matchMedia('(prefers-color-scheme: light)').matches;
  const fallback = scheme === 'light' || (scheme !== 'dark' && prefersLight) ? LIGHT_FALLBACK : DARK_FALLBACK;
  const read = (name: string, value: string): string => styles.getPropertyValue(name).trim() || value;
  return {
    background: read('--bg', fallback.background),
    foreground: read('--text', fallback.foreground),
    accent: read('--accent', fallback.accent),
    fontFamily: read('--mono', MONO_FALLBACK),
  };
}

/** 把调色板映射为 xterm 主题；选中底色用 accent 的半透明版本。 */
function toTerminalTheme(palette: Palette): ITheme {
  return {
    background: palette.background,
    foreground: palette.foreground,
    cursor: palette.accent,
    cursorAccent: palette.background,
    // xterm 只接受 CSS 颜色字符串：非 6 位 hex 时退回 xterm 默认选中色。
    selectionBackground: /^#[0-9a-f]{6}$/i.test(palette.accent) ? `${palette.accent}55` : undefined,
  };
}

/**
 * xterm.js 终端视口。
 *
 * Terminal 在组件生命周期内只创建一次；`active` 变化只切换显示与 fit，不重建终端。
 */
export const TerminalViewport = forwardRef<TerminalViewportHandle, TerminalViewportProps>(
  function TerminalViewport({ active, onInput, onResize, ariaLabel }, ref): React.JSX.Element {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const terminalRef = useRef<Terminal | null>(null);
    const fitAddonRef = useRef<FitAddon | null>(null);
    /** 当前是否可见；供 ResizeObserver 回调读取，不触发渲染。 */
    const activeRef = useRef(active);
    /** 创建 effect 里定义的 fit；激活与尺寸变化都通过它触发测量。 */
    const fitRef = useRef<() => void>(() => {});

    // 回调放进 ref：父组件重渲染换了函数引用时，不需要重建终端或重新订阅。
    const onInputRef = useRef(onInput);
    const onResizeRef = useRef(onResize);
    useLayoutEffect(() => {
      onInputRef.current = onInput;
      onResizeRef.current = onResize;
    }, [onInput, onResize]);

    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const palette = readPalette(container);
      const terminal = new Terminal({
        fontFamily: palette.fontFamily,
        fontSize: 12,
        lineHeight: 1.25,
        cursorBlink: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        screenReaderMode: true,
        theme: toTerminalTheme(palette),
      });
      const fitAddon = new FitAddon();
      terminal.loadAddon(fitAddon);
      terminal.open(container);
      terminalRef.current = terminal;
      fitAddonRef.current = fitAddon;

      const fit = (): void => {
        if (!activeRef.current) return;
        // 隐藏面板尺寸为 0，fit 会算出无效行列；直接跳过，等激活时再测。
        if (container.clientWidth === 0 || container.clientHeight === 0) return;
        if (!fitAddon.proposeDimensions()) {
          // 隐藏期间挂载的终端可能还没有字符尺寸；同尺寸 resize 会补测一次。
          terminal.resize(terminal.cols, terminal.rows);
        }
        fitAddon.fit();
      };
      fitRef.current = fit;

      const dataSubscription = terminal.onData((data) => onInputRef.current(data));
      const resizeSubscription = terminal.onResize(({ cols, rows }) => onResizeRef.current(cols, rows));

      const resizeObserver = new ResizeObserver(() => fitRef.current());
      resizeObserver.observe(container);

      // 主题切换只改 html[data-theme]；同步 xterm 配色，避免浅色页面里留一块深色终端。
      const themeObserver = new MutationObserver(() => {
        terminal.options.theme = toTerminalTheme(readPalette(container));
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

      return () => {
        themeObserver.disconnect();
        resizeObserver.disconnect();
        dataSubscription.dispose();
        resizeSubscription.dispose();
        fitAddon.dispose();
        terminal.dispose();
        terminalRef.current = null;
        fitAddonRef.current = null;
        fitRef.current = () => {};
      };
    }, []);

    useLayoutEffect(() => {
      activeRef.current = active;
      if (active) fitRef.current();
    }, [active]);

    useImperativeHandle(ref, () => ({
      write: (data) => {
        terminalRef.current?.write(data);
      },
      clear: () => {
        terminalRef.current?.clear();
      },
      focus: () => {
        terminalRef.current?.focus();
      },
    }), []);

    return (
      <div
        ref={containerRef}
        className={`terminal-view${active ? ' is-active' : ''}`}
        role="group"
        aria-label={ariaLabel ?? '终端'}
      />
    );
  },
);
