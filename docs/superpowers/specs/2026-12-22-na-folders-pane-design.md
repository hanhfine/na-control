# Pane "Thư mục NA"

Ngày: 2026-12-22. Trạng thái: thiết kế đã duyệt, chờ duyệt spec.

## Mục tiêu

Người dùng thấy mọi thư mục (git worktree) do NA sinh ra, biết vì sao từng cái còn được giữ, và điều khiển được việc dọn: dọn ngay, giữ lại, xoá từng cái.

Không làm trong bản này: khôi phục hoặc xoá các bản đã lưu, chọn nhiều thư mục một lúc, đổi các mốc thời gian của quy tắc tự dọn.

## Nguyên tắc

`scripts/clean.mjs` là nơi duy nhất quyết định giữ hay xoá. Mod chỉ gọi script và vẽ kết quả. Hàm `discover`, `keepReason`, `removeCandidate` hiện có được dùng lại, không chép sang TSX.

## Script

Mỗi lệnh in đúng một dòng JSON. Lỗi thì ghi ra stderr và thoát mã 1. Chạy không tham số và `--dry-run` giữ nguyên kết quả như bản 0.5.0, trừ việc tôn trọng thư mục được giữ.

| Lệnh | Kết quả |
|---|---|
| `--list` | `{ scannedAt, folders: Folder[] }`. Chỉ đọc, không lấy khoá dọn, không ghi tệp nào |
| `--remove <path> --branch <branch>` | `{ removed: [{ path, backup, saved }], kept: [{ path, reason }] }` |
| `--pin <path> --branch <branch>`, `--unpin <path>` | `{ pinned: boolean }` |
| `--sizes <path>...` | `{ sizes: { [path]: số KB hoặc null } }` |

```ts
type Folder = {
  path: string
  branch: string
  main: string            // repo gốc, dùng để nhóm theo project
  kind: 'run' | 'node' | 'parent'
  jobs: string[]          // tên run, ví dụ "ocr-n16"
  reason: string | null   // lý do tự dọn đang giữ; null là sẵn sàng dọn
  lock: string | null     // lý do không cho xoá tay; null là xoá được
  isPinned: boolean
  lastActivity: number    // ms
}
```

### Lý do giữ và khoá

`reason` là kết quả của `keepReason`, thêm mã `pinned` xét đầu tiên. `lock` chỉ gồm các mã sau:

| Mã | Khoá xoá tay |
|---|---|
| `pinned`, `running-run`, `process-cwd`, `process-args`, `child-worktree` | có |
| `locked-or-prunable`, `in-progress:*`, `git-error*` | có |
| `nested-repo`, `large-ignored-files`, `unmerged-parent` | có |
| `recent-activity`, `unmerged-recent`, `not-started`, `job-open`, `blocked-job`, `no-board-recent` | không |

`keepReason` dừng ở lý do đầu tiên, nên không suy ra `lock` từ `reason` được: một thư mục `recent-activity` vẫn có thể chứa repo lồng. Hàm mới `lockReason` xét đủ mọi mã khoá, độc lập với `keepReason`; hai hàm dùng chung các phép kiểm. `keepReason` giữ nguyên thứ tự của bản 0.5.0, chỉ thêm `pinned` ở đầu. Thư mục cha chưa gộp luôn có `lock` là `unmerged-parent`, dù `reason` có thể là `job-open`. Khi liệt kê, `reason` là null mà `lock` khác null thì `reason` lấy theo `lock`.

Khi liệt kê, thư mục con chưa bị xoá luôn giữ thư mục cha, kể cả khi con đã sẵn sàng dọn.

### Xoá tay

`--remove` lấy khoá dọn, tìm lại thư mục từ đầu, kiểm tra cả đường dẫn lẫn nhánh khớp, tính lại `lockReason`, rồi gọi `removeCandidate`. Vì vậy nó vẫn lưu phần chưa gộp vào `refs/na-cleaned`, ghi `na-parents.json` để còn nhận ra thư mục cha, chép tệp ngoài git sang `~/.alf/aaa/na-cleaned`, và giữ nhánh của thư mục cha.

- Không tìm thấy thư mục: `kept` với mã `not-found`. Script không bao giờ xoá đường dẫn không nằm trong danh sách nó tự tìm ra.
- Khoá dọn đang bận: `{ busy: true }`, pane báo "Đang dọn, thử lại sau".

### Giữ lại

`~/.alf/aaa/na-pins.json` có dạng `{ [path]: { branch } }`. Chỉ áp dụng khi cả đường dẫn và nhánh khớp, để thư mục mới dùng lại tên cũ không bị giữ nhầm.

- Ghi qua tệp tạm rồi đổi tên, dưới khoá riêng `na-pins.lock`, chờ tối đa 2 giây. Không dùng khoá dọn, vì một lượt dọn có thể kéo dài.
- `removeCandidate` đọc lại tệp này ngay trước khi xoá.
- Tệp hỏng: mọi lệnh dọn, xoá, liệt kê đều báo lỗi và không xoá gì.
- Mỗi lượt dọn thật bỏ các mục có thư mục không còn tồn tại.
- Giữ một thư mục không giữ các thư mục con của nó. Giữ thư mục con thì cha cũng được giữ, vì cha luôn dọn sau con.

## Mod

Phần xử lý thuần nằm ở tệp mới `hooks/folders.ts`: kiểu dữ liệu, dịch mã lý do sang tiếng Việt, nhóm, sắp thứ tự, dòng tóm tắt, định dạng dung lượng. Phần vẽ nằm ở `hooks/folders-pane.tsx`, để `register.tsx` (1087 dòng) không phình thêm. `register.tsx` chỉ nối lệnh, bộ hẹn giờ và pane.

### Dữ liệu

- Kết quả quét và dung lượng ghi vào `$.store` dưới khoá `folders` và `folder-sizes`, dùng chung cho mọi phiên. Mỗi phiên chép vào `$.state` khi `poll` chạy.
- Một lượt quét tốn khoảng 12 giây với 38 thư mục. Vì vậy chỉ quét khi pane đang được vẽ (`$.ui.panes()`, `isPlaced`): lúc mở pane, nếu kết quả cũ hơn 1 phút; sau đó 1 phút kể từ khi lượt trước xong; khi bấm "Quét lại"; và sau mỗi lần dọn, xoá, giữ hoặc bỏ giữ.
- Các phiên tranh quyền quét qua `$.store` theo cách `cleaned-at` đang làm, nên không quét trùng.
- Pane đóng: sau mỗi lượt tự dọn, mod quét một lần để dòng tóm tắt không quá cũ.
- Dung lượng: `du -sk` từng thư mục một, chỉ cho thư mục chưa đo hoặc đo quá 1 giờ. Không đọc được thì hiện "?". macOS có thể chia sẻ khối đĩa giữa các bản sao, nên số hiện là ước lượng có dấu "≈" và không cộng thành "sẽ giải phóng được".

### Màn hình

Pane NA thêm một dòng "38 thư mục, 1 sẵn sàng dọn" ở cuối; bấm vào thì mở pane id `na-folders`, tiêu đề "Thư mục NA". Chưa có dữ liệu thì hiện "Thư mục NA". `/na folders` cũng mở pane này.

Trong pane:

1. Đầu pane: tổng số, giờ quét gần nhất, "Quét lại", "Dọn ngay". Đang quét hoặc dọn thì hiện vòng xoay và khoá hai nút.
2. Nhóm của project đang mở, luôn mở ra. Một thư mục thuộc nhóm này khi `main` nằm trong thư mục phiên, hoặc thư mục phiên nằm trong `main` hay trong chính thư mục đó.
3. Các project khác, mỗi `main` một nhóm, mặc định gập, có số thư mục.

Trong nhóm: sẵn sàng dọn, rồi đang chờ (không khoá), rồi được giữ lại, rồi đang bị khoá. Cùng loại thì lâu không hoạt động nhất lên trước.

Mỗi thư mục có tên, tên run (hơn 2 thì "và N run khác"), lý do bằng tiếng Việt, dung lượng, lần hoạt động cuối, và ba nút: "Mở" (`open <path>`), "Giữ lại" hoặc "Bỏ giữ", "Xoá". Thư mục bị khoá không có nút "Xoá"; lý do đã hiện trên dòng đó.

Bấm "Xoá" thì dòng đổi thành "Xoá <tên>? Phần chưa gộp được lưu trước." với hai nút "Xoá" và "Thôi". Mỗi lúc chỉ một dòng ở bước hỏi lại. Xoá xong, toast ghi nơi đã lưu, nếu có.

"Dọn ngay" chạy đúng lượt tự dọn, bỏ qua mốc 30 phút giữa hai lượt, và đặt lại mốc đó.

### Lỗi

- Quét, dọn hoặc xoá lỗi: giữ danh sách cũ, hiện lỗi ở đầu pane kèm giờ của danh sách.
- Script từ chối xoá: hiện lý do mới của thư mục và quét lại.
- Kết quả không đúng dạng mong đợi: coi là lỗi, không vẽ một phần.

## Kiểm thử

`scripts/clean.test.mjs`, trên repo tạm:

- mỗi mã khoá chặn `--remove`; mỗi mã chờ không chặn;
- repo lồng trong thư mục vừa hoạt động vẫn bị khoá;
- xoá tay lưu commit và thay đổi chưa commit, giữ nhánh của thư mục cha;
- sai nhánh, đường dẫn ngoài danh sách: không xoá;
- giữ, bỏ giữ, giữ con kéo theo giữ cha, nhánh đổi thì hết hiệu lực, tệp hỏng thì không xoá gì;
- `--list` không ghi tệp và chạy được khi khoá dọn đang bận;
- toàn bộ test cũ vẫn qua.

`hooks/folders.test.ts` và `hooks/register.test.tsx`:

- nhóm theo project khi thư mục phiên là cha, là con hoặc trùng repo; thứ tự; mọi mã lý do đều có câu tiếng Việt, mã lạ hiện nguyên mã;
- bước hỏi lại, "Thôi", thư mục khoá không có nút "Xoá";
- lỗi giữ danh sách cũ; pane đóng thì không quét định kỳ; hai phiên không quét trùng.

Kiểm cuối: `claude plugin validate`, `claude plugin test`, và một lần `--list` trên máy thật so với `--dry-run`. Không xoá thật thư mục nào của người dùng để kiểm thử.

## Phát hành

README thêm mục về pane và `/na folders`; phiên bản lên 0.6.0.
