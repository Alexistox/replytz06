# Bank Transaction UserBot

UserBot Telegram: phát hiện giao dịch ngân hàng, auto-forward và copy.

## Control API (Cursor / Claude / Grok điều khiển)

Đặt `CONTROL_API_TOKEN` trong `.env`. Bot lắng nghe `127.0.0.1:3848`.

### Cách 2 (khuyến nghị): Cursor agent chạy trên VPS

Hướng dẫn nontech: xem [`HUONG-DAN-CACH-2.md`](./HUONG-DAN-CACH-2.md).

Tóm tắt: vào [cursor.com/agents](https://cursor.com/agents) → chọn **My Machines → replytz06** → nhờ AI gửi tin. Trên VPS agent dùng:

```bash
node control-cli.js status
node control-cli.js chats
node control-cli.js send <chatId> xin chào
```

### Gọi HTTP trực tiếp (cùng VPS)

```bash
TOKEN=... # CONTROL_API_TOKEN
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3848/status
```

Endpoints: `/health`, `/status`, `/chats`, `/chats/:id/messages`, `/chats/:id/send`, `/ai/:chatId`, `/ai/provider`, `/command`.

## Chạy

```bash
cp .env.example .env   # điền credentials
npm install
npm start
```
