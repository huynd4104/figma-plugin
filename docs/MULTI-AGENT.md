# Multi-agent — Cursor, Claude Code, Codex cùng điều khiển Figma

> Một repo MCP · một launcher · một leader bridge · nhiều agent session · (tuỳ chọn) nhiều cửa sổ Figma.

## Ba tầng — đừng trộn

| Tầng | Cái gì | Quy tắc |
|---|---|---|
| **Cài đặt** | `scripts/figma-plugin-mcp.sh` + config editor | Cả ba editor trỏ **cùng một đường dẫn tuyệt đối**. Chạy `node scripts/install-mcp-global.mjs` sau khi build hoặc đổi chỗ repo. |
| **Bridge** | Leader trên `localhost:38470` | Process MCP **đầu tiên** = leader (giữ kết nối plugin). Các process sau = **follower** (forward qua `/rpc`). `figma_status.mode` báo `"leader"` hoặc `"follower"` — cả hai vẫn gọi tool bình thường. |
| **Canvas** | Plugin Figma + **channel** | Một cửa sổ Figma = một channel. Nhiều agent có thể cùng bridge; routing tới đúng cửa sổ qua `channel` hoặc **session picker** trong plugin UI. |

## Cài / đồng bộ sau khi sửa code

```bash
cd /path/to/figma-plugin
npm run build
node scripts/install-mcp-global.mjs   # hoặc: npm run install:mcp
```

Sau đó **restart** từng editor (hoặc tắt/bật MCP `figma-plugin`).

### Sửa server (`src/server/`) — leader phải chạy bản mới

Follower forward `figma_write` về leader. Nếu leader còn process cũ trên 38470, code mới **không** có hiệu lực cho write.

```bash
# Ai đang giữ 38470?
lsof -nP -iTCP:38470 -sTCP:LISTEN
# Dừng hết, rồi mở lại MCP từ editor anh muốn làm leader
pkill -f "figma-plugin/dist/server/index.js"
```

Editor mở MCP **đầu tiên** sau lệnh trên sẽ elect leader với build vừa build.

Leader chết → follower đầu tiên thấy (forward bị refused, hoặc `/health` refused) **takeover ngay trên đúng port đó** và plugin tìm lại trong ~0,5 s. Leader chỉ *bận* (process còn sống, `/health` trả chậm) thì vẫn được follow — không ai nhảy sang port+1 làm leader thứ hai.

### Sửa plugin (`src/plugin/`) — reload plugin trong Figma

Server-side fix áp ngay; plugin-side fix cần **chạy lại** plugin: Figma → Plugins → Development → Figma Plugin MCP.

## Điều khiển canvas khi nhiều agent

### Một cửa sổ Figma (thường gặp)

Không cần `channel` hay `file`. Mọi agent dùng chung một file; ops xếp hàng FIFO trên connection đó.

### Nhiều cửa sổ Figma — AI tự nắm file/page

Agent **không** hỏi user bấm Connect. Đọc `figma_status.channels` (file, page, `focused`) rồi truyền `file` / `page` (fuzzy: `"klopop"` → `"Klopop official"`, `"flow"` → `"Flows"`). Session **nhớ** target sau lệnh đầu.

- **Khác file** (Klopop vs figma-plugin-test) → mỗi file một channel, **chạy song song**.
- **Cùng file, khác page**, mỗi page một cửa sổ (Window → New window) → song song. Pass page (e.g. `"Flows"`).
- **Cùng file + cùng page, mỗi agent một góc** → mở page đó thêm cửa sổ (Window → New window, bật plugin ở mỗi cửa sổ). Agent mới tự vào cửa sổ ít agent nhất và giữ nguyên cửa sổ đó → song song thật. Chỉ một cửa sổ thì các agent xếp hàng trên nó (vẫn khá nhanh: agent nghĩ ~80% thời gian, plugin rảnh). Giao mỗi agent một section riêng — hai agent sửa cùng một node thì bản sau đè bản trước, và node agent kia vừa tạo có thể trễ một chút mới thấy.

Cửa sổ user vừa click (`focused`) là default cho session mới chưa truyền `file`. `channel` id vẫn dùng được, không bắt buộc.

**Cửa sổ reload / mất kết nối.** Op của session đang gắn với cửa sổ đó (hoặc truyền `file`/`page` khớp nó) **chờ tối đa 15 s** cho cửa sổ quay lại — không tự nhảy sang file khác. Quá 15 s: nếu cửa sổ quay lại với channel mới (cùng file) thì session đi theo; nếu không, lỗi `CHANNEL_NOT_FOUND` nêu tên file/page cũ — truyền `file` để đổi mục tiêu. Hai cửa sổ cùng một file không còn giành channel của nhau: cửa sổ mở sau nhận channel riêng.

### Nhiều agent, một cửa sổ

- Mỗi MCP process có `mySessionId` trong `figma_status`.
- `figma_write` có thể truyền `sessionId` — `state` persist **theo session trên leader**.
- Hai agent không chia `state` trừ khi cố ý dùng cùng `sessionId`.

## Checklist hàng ngày

1. Figma Desktop + plugin Figma Plugin MCP bật (đèn xanh).
2. Mở editor(s) cần dùng — MCP tự elect leader/follower.
3. Agent gọi `figma_status` trước khi vẽ; đọc `hints` nếu có lỗi.
4. Sau `npm run build` ở repo MCP: kill leader cũ hoặc restart toàn bộ editor.

## Không nên

| Việc | Hậu quả |
|---|---|
| Mỗi editor một cách spawn (`node dist/...` vs `figma-plugin-mcp.sh`) | Follower không đọc token discovery → "0 tools" |
| Config per-project thay vì global | Chỉ hoạt động trong một folder |
| Hai leader cùng lúc (hai process bind port khác nhau, hai plugin cohort) | Chỉ khi **cố ý** tách file Figma — không phải default |
| Bỏ qua `figma_status` khi lỗi | Retry mù — đọc `hints` trước |

## Tham chiếu

- Cài đặt chi tiết: [`INSTALL.md`](./INSTALL.md)
- Channel routing: [`ARCHITECTURE.md`](../ARCHITECTURE.md) § Channel routing
- Tool `figma_status`, session state: [`TOOLS.md`](./TOOLS.md)
