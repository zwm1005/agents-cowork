import { Component, memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import Markdown, { type Components, type UrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  Check,
  Copy,
  Image as Picture,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
  X,
} from '@phosphor-icons/react'
import { messageUrl } from './protocol'
import './message-content.css'

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState('')
  const timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  async function copy() {
    try {
      await window.desk.copy(text)
      setStatus('已复制')
    } catch {
      setStatus('复制失败')
    }
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setStatus(''), 1800)
  }
  return (
    <button type="button" className="message-copy" title={label} aria-label={label} onClick={copy}>
      {status === '已复制' ? <Check weight="bold" /> : <Copy />}
      <span aria-live="polite">{status || '复制'}</span>
    </button>
  )
}

function ImageViewer({ src, alt, dismiss }: { src: string; alt: string; dismiss: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [original, setOriginal] = useState(false)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const toggle = () => setOriginal((v) => !v)
  const label = original ? '适应窗口' : '原始大小'
  return createPortal(
    <dialog ref={ref} className="image-viewer" aria-label="图片预览" onClose={dismiss}>
      <div className="viewer-bar">
        <span>{alt}</span>
        <button onClick={toggle} type="button">
          {original ? <MagnifyingGlassMinus /> : <MagnifyingGlassPlus />}
          {label}
        </button>
        <button type="button" title="关闭预览 (Esc)" aria-label="关闭预览" onClick={dismiss}>
          <X size={20} />
        </button>
      </div>
      <div
        className={'image-stage' + (original ? ' original' : '')}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            dismiss()
          }
        }}
      >
        <img src={src} alt={alt} referrerPolicy="no-referrer" onClick={toggle} />
      </div>
    </dialog>,
    document.body
  )
}

// 外链在读者主动加载前不发起请求。截图和内嵌图片不经过外部服务。
export function MessageImage({
  src,
  alt,
  thumbnail = 'bug-image',
}: {
  src: string
  alt: string
  thumbnail?: string
}) {
  const remote = messageUrl(src)
  const [load, setLoad] = useState(!remote)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  if (!src || failed) {
    return (
      <span className="image-hint">
        <Picture />
        图片不可用 · {alt}
      </span>
    )
  }
  if (!load && remote) {
    return (
      <button
        type="button"
        className="image-request"
        title={remote.href}
        onClick={() => setLoad(true)}
      >
        <Picture size={16} /> 加载图片 · {remote.host}
        {alt !== '图片' && ' · ' + alt}
      </button>
    )
  }
  return (
    <>
      <button
        type="button"
        className="image-thumb"
        aria-label={'查看大图 · ' + alt}
        title="查看大图"
        onClick={() => setOpen(true)}
      >
        <img
          className={thumbnail}
          src={src}
          alt={alt}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </button>
      {open && <ImageViewer src={src} alt={alt} dismiss={() => setOpen(false)} />}
    </>
  )
}

const safeUrl: UrlTransform = (url, key) => {
  if (
    key === 'src' &&
    /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)
  ) {
    return url
  }
  return messageUrl(url)?.href
}

const components: Components = {
  img({ src, alt }) {
    const url = typeof src === 'string' ? src : ''
    return <MessageImage key={url} src={url} alt={alt || '图片'} />
  },
  a({ href, children, node }) {
    if (
      !href ||
      node?.children.some((child) => child.type === 'element' && child.tagName === 'img')
    ) {
      return <>{children}</>
    }
    return (
      <a
        href={href}
        title={href}
        onClick={(e) => {
          e.preventDefault()
          void window.desk.openMessageLink(href).catch(() => {})
        }}
      >
        {children}
      </a>
    )
  },
  pre({ children, node }) {
    const code = node?.children[0]
    const value = code?.type === 'element' ? code.children[0] : undefined
    const language =
      code?.type === 'element'
        ? String(code.properties.className || '').replace(/^language-/, '')
        : ''
    return (
      <div className="code-block">
        <div className="code-tools">
          <span>{language || '代码'}</span>
          {value?.type === 'text' && (
            <CopyButton label="复制代码" text={value.value.replace(/\n$/, '')} />
          )}
        </div>
        <pre>{children}</pre>
      </div>
    )
  },
  table({ children }) {
    return (
      <div className="table-scroll">
        <table>{children}</table>
      </div>
    )
  },
}

// Markdown 转为 React 节点，保留原始 HTML 为文字。单条解析失败时不影响其余消息。
class MarkdownBoundary extends Component<{ text: string; children: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <div className="message-plain">{this.props.text}</div>
    ) : (
      this.props.children
    )
  }
}

// 桌面端每秒更新连接状态，避免反复解析已显示的消息。
export const MessageContent = memo(function MessageContent({
  text,
  reply = false,
}: {
  text: string
  reply?: boolean
}) {
  const prefix = reply ? text.match(/^(已完成|已回复|受阻) · /)?.[0] : undefined
  const source = prefix ? text.slice(prefix.length) : text
  // 长日志仍可完整展示、选取和复制，避免在渲染进程为海量文本构建语法树。
  if (source.length > 131072) {
    return <div className="message-plain">{text}</div>
  }
  return (
    <div className="message-md">
      {prefix && <span className="reply-state">{prefix.slice(0, -3)}</span>}
      <MarkdownBoundary text={source}>
        <Markdown remarkPlugins={[remarkGfm]} components={components} urlTransform={safeUrl}>
          {source}
        </Markdown>
      </MarkdownBoundary>
    </div>
  )
})
