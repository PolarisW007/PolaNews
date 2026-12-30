/** Redis URL 的输出处理：日志里不能出现 userinfo 中的密码。 */

/**
 * 屏蔽 URL userinfo 中的密码，用于日志与错误信息；用户名与主机原样保留。
 * @param {string} url 例如 redis://user:secret@host:6379
 * @returns {string} 例如 redis://user:***@host:6379；没有密码时原样返回
 */
export function maskRedisUrl(url) {
  return url.replace(/\/\/([^/@]*)@/, (_match, userinfo) => {
    const colon = userinfo.indexOf(':');
    if (colon < 0) return `//${userinfo}@`;
    return `//${userinfo.slice(0, colon)}:***@`;
  });
}
