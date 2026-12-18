import { useEffect, useState } from 'react';
import { fetchBlobUrl } from './api.js';

/**
 * 用带鉴权头的请求取回一张图片，返回可以直接给 <img src> / CSS url() 用的 blob: 地址。
 * <img> 和 CSS background 带不了 Authorization 头，而 /api/skin/image、/api/sessions/:id/raw 现在都要令牌。
 */
export function useAuthedImageUrl(url: string | null | undefined): string | null {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);

  useEffect(() => {
    setObjectUrl(null);
    if (!url) return;
    let cancelled = false;
    let created: string | null = null;
    fetchBlobUrl(url)
      .then((u) => {
        if (cancelled) {
          URL.revokeObjectURL(u);
          return;
        }
        created = u;
        setObjectUrl(u);
      })
      .catch(() => {
        /* 取不到就不显示背景图 */
      });
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [url]);

  return objectUrl;
}
