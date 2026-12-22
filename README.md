# na-control

Mod cho Claude Code: đổi mode của agent NA ngay trên ô chat, giữ queue ý tưởng và đưa kết quả của NA vào phiên con của từng việc, tự dọn thư mục job đã xong và cho xem, giữ hoặc xoá các thư mục đó.

## Cần có

- Lệnh `aaa` của ALF tại `~/.alf/bin/aaa`. Thiếu nó thì queue vẫn chạy, nhưng relay báo lỗi và không có tin từ NA.
- Bản Claude Code hỗ trợ mod. Đã chạy test trên engine 2.1.354 của app desktop.

## Cài

Trong Claude Code ở terminal:

```
/plugin install na-control --marketplace hanhfine/na-control
```

Từ shell:

```bash
claude plugin install na-control --marketplace hanhfine/na-control
```

Trong app desktop: bấm **+** cạnh ô chat, chọn **Plugins**, **Add marketplace** với `hanhfine/na-control`, rồi **Add plugin**.

Nếu repo để private, máy cài phải có quyền đọc repo và đã đăng nhập git với GitHub.

## Dùng

Thanh trên ô chat có ba nút:

- **claude**: Claude tự trả lời và tự làm, không gọi NA. Queue đứng yên.
- **normal**: tin gõ vào tới Claude ngay, Claude tự động làm theo quy trình NA.
- **idle**: tin gõ vào được xếp vào queue. Claude rảnh thì nhận ý đầu tiên và làm theo quy trình NA, xong ý này mới sang ý sau.

Ở idle, lệnh `/...`, thông báo của app và tin có tệp đính kèm vẫn đi thẳng tới Claude. Muốn hỏi hoặc trả lời Claude ngay thì bấm **claude** trước.

Nút **Tạm dừng** giữ queue lại, nút **Queue** mở pane danh sách. Queue lưu riêng cho từng project. Lệnh tương đương:

```
/na [claude|normal|idle|pause|resume|folders|add <ý tưởng>]
```

### Bảng task và số NA

Pane NA xếp từ trên xuống: **Cần bạn quyết** (chỉ hiện khi có), **Task đã chia**, NA khác đang chạy, rồi **Queue** (3 ý đầu, bấm **Xem thêm** để hiện hết).

Mỗi việc là một dòng tiến độ, ví dụ `đạt 3/7 · gộp 1/6 · 4 NA đang chạy`. Bấm tên việc để mở hoặc đóng bảng kanban của nó. Việc đang chạy tự mở; không có việc nào chạy thì việc mới nhất chưa xong mở. Bảng chỉ có task lá:

| Cột | Gồm |
|---|---|
| Chờ làm | task chưa giao |
| Đang làm | có NA đang làm hoặc đang sửa |
| Review | NA đang review, đang chờ Claude, hoặc cần bạn quyết (viền đỏ) |
| Đạt | Claude đã xác nhận đạt |

Thẻ có NA đang chạy hiện vòng xoay cạnh số NA đang làm (`1 NA`) hoặc số reviewer đã xong (`xong 2/5`). Trên terminal vòng này đứng yên.

Thẻ tự chuyển cột theo run NA và báo cáo của Claude, không kéo thả được. Nút gộp do Claude làm nên không có thẻ, chỉ đếm ở số "gộp". Pane hẹp thì các cột xếp chồng và cột trống được ẩn.

Thẻ chưa đạt ghi số NA, ví dụ `1 làm · 5 review`. Bấm vào thẻ để hiện hai bộ nút − / +:

- **Làm** (1 đến 8): nhiều hơn 1 thì Claude tách lá thành từng ấy phần độc lập. Lá không tách được đủ thì Claude giao ít hơn và nói rõ.
- **Review** (0 đến 5): ít hơn 5 thì các reviewer chia nhau đủ 5 mục soát; 0 thì Claude tự soát.

Di chuột vào thẻ thì hiện nút **×** để xóa task khỏi bảng (trên terminal nút luôn hiện). Xóa task chưa đạt nghĩa là không làm task đó nữa: bấm **Báo Claude áp dụng** để Claude biết ngay, không thì Claude thấy ở lần đọc bảng kế tiếp. Run đang chạy không bị dừng. Muốn lấy lại thì nhắn Claude thêm lại task.

Dòng **Mặc định** áp dụng cho mọi lá chưa chỉnh riêng (ban đầu 1 NA làm, 5 NA review). Claude đọc các số này trước mỗi lần giao việc hoặc mở review. Muốn Claude nhận ngay thì bấm **Báo Claude áp dụng**. Run đang chạy không bị dừng.

Việc đã xong vẫn nằm trong pane. Khi có hơn 10 việc thì việc xong cũ nhất được bỏ đi; việc chưa xong luôn được giữ, tới khi bạn bấm ×.

Mỗi phiên Claude có bảng task và số mặc định riêng: đổi phiên thì bảng đổi theo. Mode và queue dùng chung cho các phiên cùng project. Mục **NA khác đang chạy, mọi phiên** gồm cả run của phiên khác, vì `aaa agent list` không cho biết run thuộc phiên nào.

### Phiên con cho tin NA

Tin đầu tiên của một việc (`ocr` trong `ocr-n16`) mở một phiên con mang theo hội thoại hiện có; các tin sau của việc đó vào tiếp phiên con ấy. Phiên con soát, mở review, giao sửa và gộp. Phiên chính chỉ nhận báo cáo khi việc đã xong, cần bạn quyết, bị lỗi hoặc không rõ trạng thái.

Phiên con là agent chạy nền trong cùng phiên, xem được ở danh sách tác vụ. Tin không rõ thuộc việc nào vào một phiên con chung. Không mở được phiên con thì tin vào phiên chính như trước.

### Tự dọn thư mục job

Khoảng 30 phút một lần khi có phiên Claude đang mở, mod chạy `scripts/clean.mjs` (cần `node`) để xoá worktree NA đã dùng xong. Script nhận ra chúng theo bản ghi run của NA và reflog của nhánh, tên thư mục cha đặt thế nào cũng được:

| Thư mục | Xoá khi |
| --- | --- |
| NA làm một run trong đó, hoặc Claude tạo cho một nút (`na-…`, nhánh `na/…`) | run xong và nút đã "đạt" trên bảng task; phần chưa gộp được lưu trước khi xoá |
| Thư mục cha: NA xuất phát từ đó, hoặc nhánh của nút được tách ra từ đó | mọi nút của việc đã "đạt", các thư mục con đã dọn, đã gộp vào nhánh của repo gốc, `main`, `master` hoặc nhánh nó được tách ra |

- **Luôn giữ** khi còn run hoặc chương trình dùng thư mục, vừa có hoạt động trong 30 phút, đang merge/rebase, bị khoá, hoặc nút đang "bị chặn".
- **Nút chưa đạt** được giữ tới 24 giờ kể từ lần hoạt động cuối. Phần chưa gộp luôn được lưu vào `refs/na-cleaned/<tên>-<giờ>` trước khi xoá. Riêng thư mục cha thì không bao giờ xoá khi chưa gộp, và nhánh của nó luôn được giữ.
- **Việc không có trên bảng task** thì xoá khi đã gộp, chưa gộp thì chờ 24 giờ; thư mục cha còn phải nằm yên 24 giờ.
- **Tệp bị `.gitignore` bỏ qua** mà repo gốc không có bản giống hệt được chép vào `~/.alf/aaa/na-cleaned/<tên>-<giờ>/`; hơn 200 MB thì giữ nguyên thư mục. Các thư mục sinh lại được như `node_modules`, `build`, `dist`, `.gradle`, `Library` thì không lưu.
- **Worktree không dính tới NA** thì không đụng tới.
- Gộp kiểu squash không được nhận ra là đã gộp.

Xem trước sẽ xoá gì và vì sao giữ:

```bash
node scripts/clean.mjs --dry-run
```

Lấy lại phần đã lưu, chạy trong repo gốc:

```bash
git for-each-ref refs/na-cleaned
```

```bash
git switch -c <nhánh mới> refs/na-cleaned/<tên>-<giờ>
```

### Pane Thư mục NA

Bấm dòng thư mục ở cuối pane NA, ví dụ `38 thư mục, 1 sẵn sàng dọn`, hoặc gõ `/na folders`. Pane liệt kê các thư mục NA tạo ra mà lượt tự dọn xét tới, kèm tên run, lý do còn giữ, dung lượng và lần hoạt động cuối. Thư mục của project đang mở luôn hiện; project khác gập lại, bấm tên để mở.

| Nút | Làm gì |
| --- | --- |
| **Mở** | mở thư mục trong Finder |
| **Giữ lại** / **Bỏ giữ** | không cho lượt tự dọn lẫn nút Xoá đụng tới thư mục; nhánh trong thư mục đổi thì hết hiệu lực. Giữ thư mục con thì thư mục cha cũng được giữ |
| **Xoá** | hỏi lại rồi xoá ngay, không chờ đạt, gộp hay 24 giờ |

Thư mục đang bị khoá không có nút **Xoá**, lý do ghi ngay trên dòng: NA hoặc chương trình khác đang dùng, đang merge/rebase, bị git khoá, có repo khác bên trong, tệp ngoài git quá 200 MB, được giữ lại, hoặc là thư mục cha chưa gộp hay còn thư mục con. Lúc xác nhận, script xét lại một lần nữa và từ chối nếu thư mục vừa bị khoá.

Phần chưa gộp và tệp bị `.gitignore` bỏ qua được lưu như khi tự dọn: `refs/na-cleaned/<tên>-<giờ>` và `~/.alf/aaa/na-cleaned/<tên>-<giờ>/`. Danh sách giữ lại nằm ở `~/.alf/aaa/na-pins.json`.

**Quét lại** đọc lại danh sách; khi pane đang mở thì mod tự quét mỗi phút. **Dọn ngay** chạy lượt tự dọn mà không chờ đủ 30 phút.

## Quy trình trong CLAUDE.md

Mod nhắc Claude làm "theo quy trình NA trong CLAUDE.md", nên project cần có quy trình đó. Mẫu ngắn:

```markdown
# Quy trình Claude + NA

- Mode `claude`: Claude tự trả lời và tự làm, không giao NA. Mode `normal`, `idle`: tự động theo quy trình dưới đây.
- Claude viết spec, chia việc thành cây, gộp kết quả. NA làm từng lá và review.
- Context của NA là 32k token: mỗi lá có một mục tiêu và dùng khoảng 20k token trở xuống.
- Chia cây xong thì gọi tool `task_board`; gọi lại trước mỗi lần giao lá hoặc mở review và làm đúng số NA nó trả về. Nút đạt thì cập nhật `status: "passed"`.
- Tên run là `<việc>-n16` (nhiều NA một lá: `<việc>-n16-a1`, `-a2`…); reviewer là `<việc>-n16-r1`, `-r2`…, mặc định 5.
- Chỉ gộp nút cha khi cả hai con đều đạt.
- `priority` theo mode NA hiện tại. Giao xong thì kết thúc lượt, mod chuyển tin NA vào phiên con của việc đó.
- Xong một ý tưởng từ queue thì gọi `idea_done` với `status: "done"`; cần người dùng quyết thì `status: "blocked"` kèm câu hỏi.
```

## Phát triển

```bash
claude plugin test .
node --test scripts/clean.test.mjs
claude plugin validate .
```
