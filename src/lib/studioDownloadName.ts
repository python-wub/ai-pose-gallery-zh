/** Windows 文件名非法字符与控制字符 */
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * AI 角色合成台生成记录的下载文件名：使用卡片下方显示的 recipeSummary（人物名 + 姿势说明），
 * 替换 Windows 非法字符，保留原下载扩展名 .png。
 */
export function studioResultDownloadName(summary: string | undefined, extension = 'png'): string {
  let base = (summary ?? '')
    .replace(ILLEGAL_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  if (!base) base = '自定义合成'
  if (RESERVED_NAMES.test(base)) base = '_' + base
  if (base.length > 150) base = base.slice(0, 150).replace(/[. ]+$/g, '')
  return base + '.' + extension
}
