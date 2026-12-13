/**
 * Pi 扩展交互面板（P4）。
 *
 * 把扩展的 select/confirm/input/editor 映射为原生表单控件：标题、消息与选项一律
 * 按纯文本展示，不解析 Markdown，也不把答案写回对话时间线。
 *
 * 组件不持有权威待答状态：待答请求由 {@link SessionConnection} 的快照驱动，
 * 这里只负责一次显式提交、提交中的防重与本地输入清理。断线或切会话后由调用方
 * 卸载本组件（`key` 变化或请求清空），迟到的结果不会再显示。
 */
import { useRef, useState } from 'react';
import {
  MAX_EXTENSION_UI_VALUE_LENGTH,
  type ExtensionUiInteractiveMethod,
  type ExtensionUiRequest,
  type ExtensionUiResponse,
} from '@pi-workspace/protocol';
import type { ExtensionUiRespondOutcome } from './session-connection.ts';

/** 表单当前输入：select 用下标（避免选项空字符串与占位符混淆），其余用文本。 */
export type ExtensionUiAnswer = {
  optionIndex: number | null;
  text: string;
};

/** 交互方法的中文标签。 */
export function extensionUiMethodLabel(method: ExtensionUiInteractiveMethod): string {
  switch (method) {
    case 'select':
      return '选择';
    case 'confirm':
      return '确认';
    case 'input':
      return '输入';
    case 'editor':
      return '编辑';
  }
}

/** 构造肯定回答；取消请用 {@link extensionUiCancelResponse}。 */
export function extensionUiAnswerResponse(
  request: ExtensionUiRequest,
  answer: ExtensionUiAnswer,
): ExtensionUiResponse {
  switch (request.method) {
    case 'select': {
      const option = answer.optionIndex === null ? undefined : request.options[answer.optionIndex];
      return {
        type: 'extension_ui_response',
        requestId: request.requestId,
        method: 'select',
        value: option ?? null,
      };
    }
    case 'confirm':
      return {
        type: 'extension_ui_response',
        requestId: request.requestId,
        method: 'confirm',
        confirmed: true,
      };
    case 'input':
      return {
        type: 'extension_ui_response',
        requestId: request.requestId,
        method: 'input',
        value: answer.text,
      };
    case 'editor':
      return {
        type: 'extension_ui_response',
        requestId: request.requestId,
        method: 'editor',
        value: answer.text,
      };
  }
}

/** 构造取消回答：select/input/editor 用 null，confirm 用 false。 */
export function extensionUiCancelResponse(request: ExtensionUiRequest): ExtensionUiResponse {
  if (request.method === 'confirm') {
    return {
      type: 'extension_ui_response',
      requestId: request.requestId,
      method: 'confirm',
      confirmed: false,
    };
  }
  if (request.method === 'select') {
    return {
      type: 'extension_ui_response',
      requestId: request.requestId,
      method: 'select',
      value: null,
    };
  }
  if (request.method === 'input') {
    return {
      type: 'extension_ui_response',
      requestId: request.requestId,
      method: 'input',
      value: null,
    };
  }
  return {
    type: 'extension_ui_response',
    requestId: request.requestId,
    method: 'editor',
    value: null,
  };
}

/**
 * 提交结果对应的可读提示。
 *
 * `accepted` 只表示服务端收到，仍等待随后的 `extension_ui_settled`，因此这里不给
 * 成功结论；错误码不透传服务端原文，避免把内部信息带进界面。
 */
export function extensionUiOutcomeMessage(outcome: ExtensionUiRespondOutcome): string | null {
  switch (outcome.status) {
    case 'accepted':
      return null;
    case 'unknown':
      return '连接状态待确认，答案未提交。请等连接恢复后再提交。';
    case 'disconnected':
      return '连接已断开，答案未提交。恢复后请手动重新提交。';
    case 'error':
      return outcome.error.code === 'STALE_REQUEST'
        ? '该请求已结束，无需再回答。'
        : '提交失败，请重试。';
  }
}

type SubmitPhase = 'idle' | 'sending' | 'answered';

/**
 * 扩展交互表单。
 *
 * @param request 当前权威待答请求；新请求必须换 `key`（requestId）以清空草稿。
 * @param ready 连接是否 `ready`；否则控件只读展示、按钮禁用。
 * @param onSubmit 提交单个响应；不会自动重试，结果只用于本组件的局部反馈。
 */
export function ExtensionUiPanel(props: {
  request: ExtensionUiRequest;
  ready: boolean;
  onSubmit: (response: ExtensionUiResponse) => Promise<ExtensionUiRespondOutcome>;
}): React.JSX.Element {
  const { request } = props;
  const [optionIndex, setOptionIndex] = useState<number | null>(null);
  const [text, setText] = useState(request.method === 'editor' ? request.prefill : '');
  const [phase, setPhase] = useState<SubmitPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  /** 同一帧内连点两次时 state 尚未更新，用同步标志挡住第二次发送。 */
  const sendingRef = useRef(false);

  const titleId = `extension-ui-title-${request.requestId}`;
  const controlId = `extension-ui-control-${request.requestId}`;
  const messageId = `extension-ui-message-${request.requestId}`;

  const canAnswer = props.ready
    && phase === 'idle'
    && (request.method !== 'select' || optionIndex !== null);

  const send = async (response: ExtensionUiResponse): Promise<void> => {
    if (!canAnswer || sendingRef.current) return;
    sendingRef.current = true;
    setPhase('sending');
    setError(null);
    let outcome: ExtensionUiRespondOutcome;
    try {
      outcome = await props.onSubmit(response);
    } catch {
      outcome = {
        status: 'error',
        requestId: response.requestId,
        error: { code: 'CLIENT_FAILED', message: '' },
      };
    } finally {
      sendingRef.current = false;
    }
    if (outcome.status === 'accepted') {
      // 服务端已接收，等待 settled 卸载面板；先清掉本地草稿，避免残留答案。
      setOptionIndex(null);
      setText('');
      setPhase('answered');
      return;
    }
    setError(extensionUiOutcomeMessage(outcome));
    setPhase('idle');
  };

  const hint = phase === 'sending'
    ? '提交中…'
    : phase === 'answered'
      ? '已提交，等待扩展确认。'
      : error ?? (props.ready ? null : '连接未就绪，暂不能提交。');

  return (
    <form
      className="composer"
      data-testid="extension-ui"
      aria-label={`扩展请求：${extensionUiMethodLabel(request.method)}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!canAnswer) return;
        void send(extensionUiAnswerResponse(request, { optionIndex, text }));
      }}
    >
      <div className="source-head">
        <span className="source-label">扩展请求</span>
        <span className="source-note">{extensionUiMethodLabel(request.method)}</span>
      </div>

      <p className="msg-body" id={titleId} data-testid="extension-ui-title">{request.title}</p>

      {request.method === 'select' && (
        <label className="field" htmlFor={controlId}>
          <span>选择一项</span>
          <select
            id={controlId}
            className="model-select"
            data-testid="extension-ui-select"
            value={optionIndex === null ? '' : String(optionIndex)}
            aria-describedby={titleId}
            disabled={!props.ready || phase !== 'idle'}
            onChange={(event) => {
              setOptionIndex(event.target.value === '' ? null : Number(event.target.value));
              setError(null);
            }}
          >
            <option value="">请选择…</option>
            {request.options.map((option, index) => (
              <option key={index} value={String(index)}>{option}</option>
            ))}
          </select>
        </label>
      )}

      {request.method === 'confirm' && (
        <p className="msg-body" id={messageId} data-testid="extension-ui-message">{request.message}</p>
      )}

      {request.method === 'input' && (
        <label className="field" htmlFor={controlId}>
          <span>回答</span>
          <input
            id={controlId}
            data-testid="extension-ui-input"
            value={text}
            maxLength={MAX_EXTENSION_UI_VALUE_LENGTH}
            placeholder={request.placeholder}
            aria-describedby={titleId}
            disabled={!props.ready || phase !== 'idle'}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
          />
        </label>
      )}

      {request.method === 'editor' && (
        <label className="field" htmlFor={controlId}>
          <span>内容</span>
          <textarea
            id={controlId}
            data-testid="extension-ui-editor"
            rows={6}
            value={text}
            maxLength={MAX_EXTENSION_UI_VALUE_LENGTH}
            aria-describedby={titleId}
            disabled={!props.ready || phase !== 'idle'}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return;
              event.preventDefault();
              if (canAnswer) void send(extensionUiAnswerResponse(request, { optionIndex, text }));
            }}
          />
        </label>
      )}

      <div className="composer-actions">
        <button className="btn primary" type="submit" data-testid="extension-ui-submit" disabled={!canAnswer}>
          {request.method === 'confirm' ? '确认' : '提交'}
        </button>
        <button
          className="btn"
          type="button"
          data-testid="extension-ui-cancel"
          disabled={!props.ready || phase !== 'idle'}
          onClick={() => void send(extensionUiCancelResponse(request))}
        >
          取消
        </button>
        {hint !== null && (
          <span
            className={error !== null ? 'inline-error' : 'hint'}
            role={error !== null ? 'alert' : 'status'}
          >
            {hint}
          </span>
        )}
      </div>
    </form>
  );
}
