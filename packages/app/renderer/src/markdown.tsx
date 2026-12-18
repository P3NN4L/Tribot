import { useEffect, useState, type AnchorHTMLAttributes, type ImgHTMLAttributes, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { baseUrl, fetchBlobUrl } from './api.js';

// ===== 消息 / 文件预览共用的 Markdown 渲染 =====
// 模型输出（以及它读到的网页、文件）里可能藏着提示注入，所以这里对两样东西设了闸：
//   · 外部图片不自动加载——加载它会向对方服务器暴露 IP，也能把内容编码进 URL 带出去；
//   · 链接一律交给系统浏览器打开，不在应用窗口里导航（窗口里带着 preload 暴露的接口）。

function isExternal(url: string | undefined): url is string {
  if (!url) return false;
  // 协议相对地址（//host/x）实际指向别的站点，按外部算
  if (/^\/\//.test(url)) return true;
  return /^https?:\/\//i.test(url) && !url.startsWith(`${baseUrl()}/`);
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return '外部'; }
}

type ImageProps = ImgHTMLAttributes<HTMLImageElement> & { node?: unknown };

function SafeImage({ src, alt, node: _node, ...rest }: ImageProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setObjectUrl(null);
    setFailed(false);
  }, [src]);

  if (!isExternal(src)) return <img src={src} alt={alt ?? ''} {...(rest as ImgHTMLAttributes<HTMLImageElement>)} />;

  const host = hostOf(src);
  if (failed) return <span className="img-remote img-remote-failed">外部图片加载失败（{host}）</span>;
  if (objectUrl) return <img src={objectUrl} alt={alt ?? ''} />;
  return (
    <button
      type="button"
      className="img-remote img-remote-pending"
      title="外部图片不会自动加载：加载它会向对方服务器暴露你的 IP，也可能被用来带出对话内容。确认来源可信再点。"
      onClick={() => {
        fetchBlobUrl(`${baseUrl()}/api/img?url=${encodeURIComponent(src!)}`)
          .then(setObjectUrl)
          .catch(() => setFailed(true));
      }}
    >
      外部图片 · {host}（点击加载）
    </button>
  );
}

type LinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown; children?: ReactNode };

function SafeLink({ href, children, node: _node, ...rest }: LinkProps) {
  const external = isExternal(href);
  return (
    <a
      {...(rest as AnchorHTMLAttributes<HTMLAnchorElement>)}
      href={href}
      target={external ? '_blank' : undefined}
      rel={external ? 'noopener noreferrer' : undefined}
      onClick={(e) => {
        if (!external) return;
        // 不让应用窗口自己导航走；Electron 下交给主进程用系统浏览器打开（它会校验协议）
        e.preventDefault();
        const open = (window as unknown as { tribot?: { openExternal?: (url: string) => void } }).tribot?.openExternal;
        if (typeof open === 'function') open(href);
        else window.open(href, '_blank', 'noopener,noreferrer');
      }}
    >
      {children}
    </a>
  );
}

const COMPONENTS = { img: SafeImage, a: SafeLink };

export function Markdown({ children }: { children: string }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>{children}</ReactMarkdown>;
}
