# Userbot — Cursor trên VPS

Bạn đang ở repo userbot Telegram trên VPS.

## Điều khiển bot

Chạy trong thư mục này:

```bash
node control-cli.js status
node control-cli.js chats
node control-cli.js messages <chatId> 20
node control-cli.js send <chatId> nội dung
```

Control API chỉ listen localhost (có `CONTROL_API_TOKEN` trong `.env`). `control-cli.js` đã đọc token giúp bạn.

Chỉ hành động khi admin yêu cầu rõ.
