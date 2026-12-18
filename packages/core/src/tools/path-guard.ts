import fs from 'node:fs';
import path from 'node:path';

// ===== 路径守卫（工具、server 文件预览、检查点恢复共用）=====
// 词法判断（path.resolve + 前缀比较）挡不住指向工作区外的符号链接 / junction，
// 所以凡是「必须留在某个目录内」的访问，最后都要过一次真实路径校验。

/**
 * 词法通过后再做真实路径校验，防符号链接把访问点指到工作区外。
 * 目标本身、父目录或更高祖先若是符号链接 / junction / 挂载点，都会 realpath 后再比较；
 * 目标还不存在时，向上找到最近的存在祖先，解析它之后再把不存在的尾部拼回去。
 */
export function realContained(roots: string[], target: string): boolean {
  const realOrSelf = (p: string): string => {
    try { return fs.realpathSync(p); } catch { return p; }
  };
  let cur = target;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(cur)) {
      const real = path.join(realOrSelf(cur), ...tail.reverse());
      return roots.some((root) => {
        const rr = realOrSelf(root);
        const rel = path.relative(rr, real);
        return !rel.startsWith('..') && !path.isAbsolute(rel);
      });
    }
    tail.push(path.basename(cur));
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

/**
 * 应用自己的数据目录里有凭证、令牌和 MCP 配置。
 * 模型可以读写 data/tasks/（默认任务目录）和 data/workspaces/（Bot 默认工作区），
 * 数据目录里的其余部分一律不碰——否则用户把仓库本身设成工作区时，read_file 就能读到 credentials.json 和 daemon.json。
 */
export function dataDirViolation(dataDir: string, abs: string): string | null {
  const rel = path.relative(path.resolve(dataDir), abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // 不在数据目录内
  if (rel === '') return '不能直接列出应用数据目录（里面是凭证与内部配置）';
  const top = rel.split(path.sep)[0].toLowerCase();
  if (top === 'tasks' || top === 'workspaces') return null;
  return `应用数据目录里只有 tasks/ 与 workspaces/ 可以访问，${path.basename(abs)} 含密钥或内部配置`;
}
