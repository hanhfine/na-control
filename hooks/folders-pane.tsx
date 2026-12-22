import type { EngineInterface, RenderInput } from 'claude-code'

import type { Folder } from '../types'
import { agoText, groupsOf, jobsText, reasonText, sizeText } from './folders'
import {
  cleanNow,
  FOLDERS_PANE,
  pinFolder,
  readFolders,
  removeFolder,
  revealFolder,
  scanFolders,
  setView,
} from './folders-run'
import { COLORS, GLYPHS, iconSvg, ROW_PX } from './look'

// Declarations throughout: past an import the engine follows `$` only into one.
type Dollar = EngineInterface

const WORKS = { scan: 'Đang quét', clean: 'Đang dọn', remove: 'Đang xoá' } as const

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export async function openFolders($: Dollar) {
  await $.ui.open({ id: FOLDERS_PANE, title: 'Thư mục NA' })
  await scanFolders($)
}

/** Lets a button return at once; what fails is told in a toast. */
function run($: Dollar, work: Promise<unknown>) {
  void work.catch(error => $.ui.toast(`NA: ${error instanceof Error ? error.message : String(error)}`))
}

export async function drawFolders($: Dollar, e: RenderInput<'Pane'>) {
  const elements = $.ui.resolve(e)
  const { Box, Button, Text } = elements
  // The terminal's table names an Svg it does not draw.
  const Svg = e.surface === 'desktop' && 'Svg' in elements ? elements.Svg : undefined
  const { list, sizes, view } = await readFolders($)
  const { scannedAt, folders: all } = list
  const { work, error, asking, open } = view
  const now = await $.clock.now()
  const { accent, muted, urgent } = COLORS
  // A scan changes nothing on disk, so removing need not wait for one.
  const isChanging = work === 'clean' || work === 'remove'
  const ask = (path: string) => run($, setView($, { asking: path }))

  const button = (key: string, label: string, onPress: () => void) => (
    <Button key={key} plain dimColor label={label} onPress={onPress} />
  )
  const row = (folder: Folder) => {
    const { path, jobs, reason, lock, isPinned, lastActivity } = folder
    const name = nameOf(path)
    const canRemove = lock === null && !isChanging
    const isAsked = canRemove && asking === path
    const rest = [jobsText(jobs), sizeText(sizes[path]?.kb), agoText(lastActivity, now)]
    return (
      <Box
        key={`folder-${path}`}
        flexDirection="column"
        paddingX={1}
        hover={{ backgroundColor: COLORS.hover }}
      >
        <Box justifyContent="space-between" gap={1}>
          <Box flexGrow={1} flexShrink={1} overflow="hidden">
            {isAsked ? (
              <Text color={urgent}>{`Xoá ${name}? Phần chưa gộp được lưu trước.`}</Text>
            ) : (
              <Text wrap="truncate-end">{name}</Text>
            )}
          </Box>
          {isAsked ? (
            <Box flexShrink={0} gap={2}>
              {button(`remove-yes-${path}`, 'Xoá', () => run($, removeFolder($, folder)))}
              {button(`remove-no-${path}`, 'Thôi', () => ask(''))}
            </Box>
          ) : (
            <Box flexShrink={0} gap={2}>
              {button(`open-${path}`, 'Mở', () => run($, revealFolder($, folder)))}
              {button(`pin-${path}`, isPinned ? 'Bỏ giữ' : 'Giữ lại', () => run($, pinFolder($, folder, !isPinned)))}
              {canRemove && button(`remove-${path}`, 'Xoá', () => ask(path))}
            </Box>
          )}
        </Box>
        <Text color={muted}>
          <Text color={reason === null ? accent : muted}>{reasonText(reason)}</Text>
          {rest.filter(part => part !== '').map(part => ` · ${part}`).join('')}
        </Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Box justifyContent="space-between" paddingX={1} gap={1} flexWrap="wrap">
        <Text color={muted}>
          {scannedAt === 0 ? 'Chưa quét lần nào' : `${all.length} thư mục · quét ${agoText(scannedAt, now)}`}
        </Text>
        {work === '' ? (
          <Box flexShrink={0} gap={2}>
            {button('folders-scan', 'Quét lại', () => run($, scanFolders($, { isForced: true })))}
            {button('folders-clean', 'Dọn ngay', () => run($, cleanNow($)))}
          </Box>
        ) : (
          <Box flexShrink={0} alignItems="center">
            {Svg ? (
              <Svg source={iconSvg('spin', accent)} alt="" width={ROW_PX} height={ROW_PX} />
            ) : (
              <Text color={accent}>{GLYPHS.spin} </Text>
            )}
            <Text color={accent}>{WORKS[work]}</Text>
          </Box>
        )}
      </Box>
      {error !== '' && (
        <Box key="folders-error" paddingX={1}>
          <Text color={urgent}>{error}</Text>
        </Box>
      )}
      {scannedAt > 0 && all.length === 0 && (
        <Box paddingX={1}>
          <Text color={muted}>NA chưa để lại thư mục nào.</Text>
        </Box>
      )}
      {groupsOf(all, await $.session.root()).map(({ main, isOwn, folders: held }) => {
        const isOpen = isOwn || open[main] === true
        return (
          <Box key={`project-${main}`} flexDirection="column" gap={isOpen ? 0.5 : 0}>
            <Box justifyContent="space-between" paddingX={1} gap={1}>
              {isOwn ? (
                <Text bold>{nameOf(main)}</Text>
              ) : (
                <Button
                  key={`group-${main}`}
                  plain
                  label={`${isOpen ? '▾' : '▸'} ${nameOf(main)}`}
                  onPress={() => run($, setView($, { open: { ...open, [main]: !isOpen } }))}
                />
              )}
              <Text color={muted}>{`${held.length} thư mục`}</Text>
            </Box>
            {isOpen && held.map(row)}
          </Box>
        )
      })}
    </Box>
  )
}
