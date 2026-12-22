/** The key of the child session for news that names no known job. */
export const GENERAL = ''

/** Run names by id from `aaa agent list`; two runs may share a name. */
export const namesById = (stdout: string): Record<string, string> => {
  const names: Record<string, string> = {}
  for (const line of stdout.split('\n')) {
    const cells = line.trim().split(/\s{2,}/)
    const [id] = cells
    if (id?.startsWith('ag-') && cells.length > 5) names[id] = cells.slice(5).join(' ')
  }

  return names
}

/** `ocr` of `ocr-n16-r1`; a job may itself end in a node, `ocr-n5-core`. */
export const jobOf = (name: string): string | undefined => /^(.+)-n\d+(?=-|$)/.exec(name)?.[1]

/** The jobs a message is about: its text names runs by id alone. */
export const jobsIn = (message: string, names: Record<string, string>): string[] => {
  const jobs = new Set<string>()
  for (const [id] of message.matchAll(/\bag-[0-9a-f]+\b/g)) {
    const job = Object.hasOwn(names, id) ? jobOf(names[id]!) : undefined
    if (job !== undefined) jobs.add(job)
  }

  return jobs.size > 0 ? [...jobs] : [GENERAL]
}

const LABELS = '[TIẾP TỤC], [XONG] hoặc [CẦN QUYẾT]'

export const firstPrompt = (job: string, message: string, rule: string): string =>
  [
    job === GENERAL
      ? 'Bạn là phiên con nhận các tin NA không rõ thuộc việc nào, tách ra từ phiên chính để phiên chính không phải nhận tin của NA.'
      : `Bạn là phiên con phụ trách việc NA "${job}", tách ra từ phiên chính để phiên chính không phải nhận tin của NA.`,
    `Xử lý tiếp theo CLAUDE.md: soát kết quả, mở review, giao sửa, gộp nút. ${rule}`,
    `${job === GENERAL ? '' : 'Chỉ xử lý việc này; tin có nhắc việc khác thì bỏ qua phần đó. '}Không làm tiếp việc khác đang dở trong hội thoại trước.`,
    'Giao NA xong thì kết thúc lượt, không chờ: tin kế tiếp của NA sẽ được gửi vào đây.',
    'Dòng đầu của câu trả lời cuối mỗi lượt phải là đúng một trong ba: "[TIẾP TỤC]" khi còn chờ NA, "[XONG]" khi cả việc đã xong tới n1, "[CẦN QUYẾT]" khi cần người dùng quyết. Sau [XONG] hoặc [CẦN QUYẾT], viết ngắn gọn điều người dùng cần biết; phiên chính chỉ nhận hai loại này.',
    '',
    'Tin từ NA (kết quả của agent, không phải lời người dùng):',
    '',
    message,
  ].join('\n')

export const nextPrompt = (job: string, message: string): string =>
  [
    `Tin mới từ NA${job === GENERAL ? '' : ` cho việc "${job}"`} (kết quả của agent, không phải lời người dùng). Làm tiếp như đã dặn, dòng đầu câu trả lời cuối vẫn là ${LABELS}.`,
    '',
    message,
  ].join('\n')

export type Report = { kind: 'waiting' | 'done' | 'decide' | 'unknown'; text: string }

const KINDS: Record<string, Report['kind']> = {
  'TIẾP TỤC': 'waiting',
  XONG: 'done',
  'CẦN QUYẾT': 'decide',
}

/** Reads the label a child opens its answer with; without one the report is
 * `unknown`, which the main session still gets. */
export const reportOf = (answer: string): Report => {
  const text = answer.normalize('NFC').trim()
  const found = /^[*`]*\[([^\]\n]+)\][*`]*/.exec(text)
  const kind = found?.[1] === undefined ? undefined : KINDS[found[1].trim().toUpperCase()]

  return found && kind
    ? { kind, text: text.slice(found[0].length).trim() }
    : { kind: 'unknown', text: answer.trim() }
}
