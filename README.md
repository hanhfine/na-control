# na-control

Mod cho Claude Code: đổi mode của agent NA ngay trên ô chat, giữ queue ý tưởng và chuyển kết quả của NA về phiên Claude.

## Cần có

- Lệnh `aaa` của ALF tại `~/.alf/bin/aaa`. Thiếu nó thì queue vẫn chạy, nhưng relay báo lỗi và không có tin từ NA.
- Bản Claude Code hỗ trợ mod. Đã chạy test trên engine 2.1.353 của app desktop.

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
/na [claude|normal|idle|pause|resume|add <ý tưởng>]
```

## Quy trình trong CLAUDE.md

Mod nhắc Claude làm "theo quy trình NA trong CLAUDE.md", nên project cần có quy trình đó. Mẫu ngắn:

```markdown
# Quy trình Claude + NA

- Mode `claude`: Claude tự trả lời và tự làm, không giao NA. Mode `normal`, `idle`: tự động theo quy trình dưới đây.
- Claude viết spec, chia việc thành cây, gộp kết quả. NA làm từng lá và review.
- Context của NA là 32k token: mỗi lá có một mục tiêu và dùng khoảng 20k token trở xuống.
- Tên run là `<việc>-n16`; 5 reviewer của lá đó là `<việc>-n16-r1` đến `-r5`.
- Chỉ gộp nút cha khi cả hai con đều đạt.
- `priority` theo mode NA hiện tại. Giao xong thì kết thúc lượt, mod chuyển tin NA về phiên.
- Xong một ý tưởng từ queue thì gọi `idea_done` với `status: "done"`; cần người dùng quyết thì `status: "blocked"` kèm câu hỏi.
```

## Phát triển

```bash
claude plugin test .
claude plugin validate .
```
