import { expect, test } from 'claude-code/testing'

import { firstPrompt, GENERAL, jobOf, jobsIn, namesById, nextPrompt, reportOf } from './child'

test('runs are named by id, two of one name included', () => {
  const list = 'ag-1  done  0m  lặng 1m  ext/ag-1  ocr-n2\nag-2  running  0m  lặng 0m  -  ocr-n2\nag-3  done  0m  lặng 0m  -\nx  y'
  expect(namesById(list)).toEqual({ 'ag-1': 'ocr-n2', 'ag-2': 'ocr-n2' })
})

test('the job is what stands before the last node', () => {
  expect(['ocr-n16-r1', 'ocr-n1', 'donjob-n2-1', 'zombie-n5-core-n16-f1-r2'].map(jobOf)).toEqual(['ocr', 'ocr', 'donjob', 'zombie-n5-core'])
  expect(['n16', 'ocr', 'ocr-next', 'ocr-n1x'].map(jobOf)).toEqual([undefined, undefined, undefined, undefined])
})

test('a message goes to each job it names, else to the general child', () => {
  const names = { 'ag-1': 'ocr-n2', 'ag-2': 'pdf-n3-r1', 'ag-3': 'ocr-n4', 'ag-4': 'lẻ' }
  expect(jobsIn('ag-2: ok\nag-1, ag-3 và ag-99', names)).toEqual(['pdf', 'ocr'])
  expect(jobsIn('ag-99, ag-4', names)).toEqual([GENERAL])
  expect(jobsIn('không có mã, constructor', names)).toEqual([GENERAL])
})

test('the prompts carry the message as it is', () => {
  const message = '  **Xong:** `ag-1` $& \n\n- "x"  '
  expect(firstPrompt('ocr', message, 'LUẬT').endsWith(`\n\n${message}`)).toBe(true)
  expect(firstPrompt('ocr', message, 'LUẬT')).toContain('việc NA "ocr"')
  expect(firstPrompt('ocr', message, 'LUẬT')).toContain('LUẬT')
  expect(firstPrompt(GENERAL, message, '')).not.toContain('Chỉ xử lý việc này')
  expect(nextPrompt('ocr', message).endsWith(`\n\n${message}`)).toBe(true)
  expect(nextPrompt(GENERAL, message)).not.toContain('cho việc')
})

test('the label is read at the very start alone', () => {
  expect(reportOf('\n[TIẾP TỤC]\nđợi')).toEqual({ kind: 'waiting', text: 'đợi' })
  expect(reportOf('**[Xong]** hết rồi')).toEqual({ kind: 'done', text: 'hết rồi' })
  expect(reportOf('`[CẦN QUYẾT]`\nA?'.normalize('NFD')).kind).toBe('decide')
  expect(reportOf('Tôi sẽ ghi\n[TIẾP TỤC]').kind).toBe('unknown')
  expect(reportOf('  ')).toEqual({ kind: 'unknown', text: '' })
  expect(reportOf('[constructor] x').kind).toBe('unknown')
})
