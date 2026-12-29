# サーバー版の設定項目

部屋のサーバー（Cloudflare版とVercel版）の設定を説明します。
はじめに両方に共通する項目を、そのあとに置き場所ごとの項目と、値の変えかたを書きます。

## 共通の項目

| 名前                            | 必須 | 既定値 | 内容                                                                                                                |
| ------------------------------- | ---- | ------ | ------------------------------------------------------------------------------------------------------------------- |
| `ACCESS_CONTROL_ALLOW_ORIGIN`   | ○    | —      | 受けるAxeのOrigin。カンマ区切りで複数書ける                                                                         |
| `DISCORD_CLIENT_ID`             | ※    | —      | ログインに使うDiscordのアプリのClient ID（→ [Discordのアプリを作る](/server/discord)）                              |
| `DISCORD_CLIENT_SECRET`         | ※    | —      | 同じアプリのClient Secret                                                                                           |
| `SESSION_SECRET`                | ※    | —      | アクセストークン、招待、部屋のアセットのトークンに署名する鍵。32文字以上の乱数                                      |
| `ROOM_RETENTION_HOURS`          |      | `24`   | 最後の1人が抜けてから部屋を消すまでの時間（1以上の整数）                                                            |
| `ADMIN_CONTACT_URL`             |      | —      | BANや緊急停止で断った人に見せる問い合わせ先（`https://`のページか`mailto:`）                                        |
| `ROOM_STORAGE_LIMIT_MB`         |      | —      | 1つの部屋に置ける画像と音声の合計（MB）。入れなければ、合計の上限は無い                                             |
| `KEPT_ROOM_DAYS`                |      | —      | 置き卓を、最後の1人が抜けてから残す日数。入れなければ置き卓は無い（→ [置き卓](#置き卓)）                             |
| `KEPT_ROOM_LIMIT`               |      | `50`   | サーバー全体で同時に置ける置き卓の数                                                                                |
| `KEPT_ROOMS_PER_ACCOUNT`        |      | `3`    | 1つのアカウントが同時に置ける置き卓の数                                                                             |
| `VAPID_PUBLIC_KEY`              |      | —      | 置き卓の通知を送る鍵の、公開鍵。入れなければ通知は無い（→ [置き卓の通知](#置き卓の通知)）                           |
| `VAPID_PRIVATE_KEY`             |      | —      | 同じ鍵の、秘密鍵                                                                                                    |
| `VAPID_SUBJECT`                 |      | —      | 通知を届けるサービスから運営する人への連絡先（`mailto:`か`https://`）                                               |
| `ADMIN_DISCORD_IDS`             |      | —      | 管理画面（`/admin`）に入れる運営する人のDiscordのユーザーID。カンマ区切り。入れなければ管理画面は無い               |
| `ADMIN_PASSKEY_RESET`           |      | —      | パスキーをすべて失くした運営する人のDiscordのユーザーID。入れたあいだだけ、新しいパスキーを登録できる               |
| `ADMIN_WEBHOOK_URL`             |      | —      | 運営する人への知らせを送るDiscordのWebhookのURL。入れなければ知らせは送らない                                       |
| `ADMIN_STORAGE_ALERT_GB`        |      | —      | 画像と音声の置き場所がこの量（GB）を超えたら知らせる。入れなければ置き場所を数えない                                |
| `REALTIME_SFU_APP_ID`           |      | —      | 通話（試験中）に使うCloudflare RealtimeのSFUのアプリのApp ID。入れなければ通話は無い（→ [通話](#通話)）             |
| `REALTIME_SFU_APP_SECRET`       |      | —      | 同じアプリのApp Secret                                                                                              |
| `REALTIME_TURN_KEY_ID`          |      | —      | 通話の声を中継するTURNのキーのID。入れなければSTUNだけで通話する                                                    |
| `REALTIME_TURN_KEY_API_TOKEN`   |      | —      | 同じキーのAPIトークン                                                                                               |
| `TRANSCRIPTION_MINUTES_PER_DAY` |      | —      | 文字起こし（試験中）で、1つの部屋が1日に文字にできる分。入れなければ文字起こしは無い（→ [文字起こし](#文字起こし)） |

### `ACCESS_CONTROL_ALLOW_ORIGIN`

Axeを配信しているページのOriginを書きます（→ [AxeのOriginを確かめる](/guide/prepare#axeのoriginを確かめる)）。
部屋のもの（作る・一覧・入る・削除）、部屋のアセット、ログインとアカウントは、ここに書いたOriginのページからしか受けません。
Discordでログインしたあとに戻る先も、ここに書いたOriginのページだけです。

- スキーム（`https://`）・ホスト名・ポートがすべて一致したときだけ通します。パスや末尾の`/`の違いは見ません。
- `*`と書くと、どのOriginからも受けます。ただし`*`は、ログインのあとに戻る先には数えません。`*`だけにすると、だれもログインできず、部屋も作れません。AxeのOriginを、名前で書いてください。

### ログインの3つ

`DISCORD_CLIENT_ID`、`DISCORD_CLIENT_SECRET`、`SESSION_SECRET`は、そろえて入れるか、どれも入れないかのどちらかにします。

- **3つとも入れる**：ログインと部屋が使えます。ふつうはこれです。
- **どれも入れない**：正しい設定ですが、ログインも部屋も使えません。部屋を作ろうとすると`503 login-unavailable`を返すので、部屋の一覧は空のままです。
- **一部だけ入れる**（`SESSION_SECRET`が32文字より短いときも）：設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

部屋を作ったあとで3つを外すと、残っている部屋は、アクセストークン、招待、部屋のアセットのトークンを一切受けなくなります。
部屋には見学としてだけ入れます。

### `SESSION_SECRET`を替えると

`SESSION_SECRET`を替えると、それまでに出したアクセストークン、招待、部屋のアセットのトークンは、すぐにすべて使えなくなります。

- ログインしている人は、ログインし直さずに済みます。リフレッシュトークンは`SESSION_SECRET`とは別に置いているので、Axeが新しいアクセストークンに替えます。
- 招待は、作り直します。前の招待で初めて入った人はPLとして覚えられるので、役割はGMが部屋で変えます。
- 部屋で入室を断っている人は、それまでどおり断ります。ただし、アカウントを作り直した人を見分ける目印は使えなくなります（→ [サーバーが預かるもの](/operate/policies#サーバーが預かるもの)）。

漏れたかもしれないときのほかは、替えなくて構いません。

### `ADMIN_DISCORD_IDS`

運営する人の管理画面に入れる人の、DiscordのユーザーIDです（→ [管理画面とBAN](/operate/admin)）。
入る人は、このアカウントでDiscordにログインしたうえで、端末のパスキーで確かめます。
DiscordのアプリのRedirectsに、`/admin/login/callback`も足してください（→ [使えるようにする](/operate/admin#使えるようにする)）。
数字でないものが入っていると、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

### `ADMIN_PASSKEY_RESET`

すべての端末のパスキーを失くした運営する人の、DiscordのユーザーIDです（→ [端末を失くしたとき](/operate/admin#端末を失くしたとき)）。
新しいパスキーを登録したら、外してください。

### `ADMIN_WEBHOOK_URL`

回数の上限を超えた送信元や、管理画面へのログインがあったときに、知らせを送るDiscordのWebhookのURLです（→ [Discordで知らせを受ける](/operate/admin#discordで知らせを受ける)）。
`https://`で始まらないと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

### `ADMIN_CONTACT_URL`

BANや緊急停止で断った人に見せる問い合わせ先です。`https://`で始まるページか、`mailto:`で始まるメールアドレスを書きます（例：`mailto:admin@example.com`）。
入れておくと、Axeが断られたことを出すときに、この問い合わせ先も出します（→ [部屋のサーバーのAPI](/reference/server-api#共通の決まり)）。
共有の回線を巻き込んだBANのように、運営する人が知らずに止めてしまった人が、申し出られるようにするためのものです。
問い合わせ先は、断られた人のだれにでも見えるので、秘密の値ではありません。
`https://`か`mailto:`で始まらないと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

### `ROOM_STORAGE_LIMIT_MB`

1つの部屋に置ける画像と音声の合計を、MB（100万バイト）の整数で書きます（例：`500`）。
置こうとしたものを足すとこれを超えるときは、`413 room-storage-full`で断ります（→ [部屋のサーバーのAPI](/reference/server-api#エラー)）。
アカウントや回線を替えながら1つの部屋に置き続ける使われかたで、置き場所の費用が積み上がるのを抑えます。
1つ1つの画像と音声の大きさの上限（画像2MiB、音声10MiB）とは別にかかります。

- 部屋ごとの合計を、置いたときと消したときに足し引きして覚えておくので、置くたびに一覧を読むことはしません。一覧を読んで数えるのは、入れたあと、その部屋で初めて置こうとしたときの1度だけです。合計は、Cloudflare版では部屋のDurable Objectに、Vercel版ではRedisに覚えます。
- すでに上限を超えている部屋の画像と音声は消しません。新しく置くものだけを断ります。
- 0より大きい整数でないと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

### `ADMIN_STORAGE_ALERT_GB`

部屋に置かれた画像と音声の合計が、この量を超えたら知らせます（→ [Discordで知らせを受ける](/operate/admin#discordで知らせを受ける)）。
GB（10億バイト）で書き、`0.5`のように小数も書けます。
置き場所の無料枠に合わせるなら、Cloudflare版のR2は`10`です。
入れたときだけ、1日1回、日本時間の3時ごろに置き場所を数えます。
0より大きい数でないと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

### `ROOM_RETENTION_HOURS`

部屋から最後の1人が抜けて、この時間が過ぎると、部屋とその画像と音声を消します（→ [部屋が消えるとき](/server/#部屋が消えるとき)）。
Cloudflare版の既定値の`24`は、`wrangler.jsonc`の`vars`に書いてあります。この行を消すと、`/v1/`の下がすべて`500 config-invalid`になるので、変えるときも消さずに値だけを書き換えます。

### 置き卓

置き卓は、何日もかけて遊ぶための部屋です。
ふつうの部屋は最後の1人が抜けてから`ROOM_RETENTION_HOURS`で消えますが、置き卓は`KEPT_ROOM_DAYS`に書いた日数のあいだ残ります。
だれかが入るたびに、日数は数え直します。画像と音声も、同じ長さで残ります。

`KEPT_ROOM_DAYS`を入れると、Axeで部屋を作るときに置き卓を選べるようになります（Axe v1.98.0から）。
入れなければ、これまでと同じに動きます。

- `KEPT_ROOM_DAYS`は1〜3650の整数です（例：`30`）。
- `KEPT_ROOM_LIMIT`と`KEPT_ROOMS_PER_ACCOUNT`は1以上の整数です。どちらかの数に達すると、新しい置き卓は作れません（`409 kept-rooms-full`）。置き卓が消えるか、GMか運営する人が削除すると、また作れます。
- 形が違うと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

残る日数が長いぶん、置き場所を使います。
入れる前に、[置き卓の費用](/operate/costs#置き卓と通知)を見て、数と`ROOM_STORAGE_LIMIT_MB`を決めてください。

日数を変えると、いまある置き卓にも新しい日数が効きます。
やめるときは`KEPT_ROOM_DAYS`を外します。新しい置き卓は作れなくなり、いまある置き卓は、作ったときの日数のあいだ残ってから消えます。
すぐに消すときは、管理画面の部屋の一覧で「置き卓」の列に「はい」と出ている部屋を選んで削除します（→ [部屋](/operate/admin#部屋)）。

### 置き卓の通知

置き卓では、Axeのページを閉じている人のブラウザに通知を送れます。
自分の手番が来た、秘話が届いた、名前を呼ばれた、投票や点呼が始まった、の4つです。GMには、決めた時間を過ぎた手番も知らせます。
通知が届くのは、Discordでログインし、Axeでその部屋の通知を入れた人だけです。部屋に入っているあいだは送りません。

使うには、`KEPT_ROOM_DAYS`に加えて、`VAPID_`で始まる3つをそろえて入れます。
一部だけだと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

1. 手元のターミナルで鍵を作ります。Node.jsが要ります。

   ```sh
   npx web-push generate-vapid-keys
   ```

2. **Public Key**に出た値を`VAPID_PUBLIC_KEY`に、**Private Key**に出た値を`VAPID_PRIVATE_KEY`に入れます。秘密鍵は、ほかの人に見せないでください。
3. `VAPID_SUBJECT`に、連絡の取れる先を書きます（例：`mailto:admin@example.com`）。通知を届けるサービス（GoogleやAppleなど）が、困ったときに連絡する先です。参加者には見えません。
4. デプロイし直します。Cloudflare版では[値の置き場所](#値の置き場所)のとおりWorkerのシークレットに、Vercel版では[値を変える](#値を変える)のとおり種類を**Secret**にして入れます。

鍵を作り直すと、それまでに通知を入れた人には届かなくなります。その人が次に部屋へ入ったときに、Axeが新しい鍵で頼み直します。
通知だけをやめるときは、3つとも外します。

Vercel版では、部屋にだれもいないあいだ、時間で送る通知（時間を過ぎた手番と、あとでまとめて送る分）が遅れます（→ [通知の遅れを縮める](#通知の遅れを縮める-任意)）。

### 通話

部屋の中で声で話せるようにする設定です。
試験中の機能で、`AXE_EXPERIMENTAL_VOICE`を付けてビルドしたAxe（v1.89.0から）でだけ使えます（→ [通話と文字起こし](/server/#通話と文字起こし)）。
声はCloudflare RealtimeのSFUを通るので、Vercel版でも、SFUのアプリはCloudflareのアカウントに作ります。

`REALTIME_SFU_APP_ID`と`REALTIME_SFU_APP_SECRET`は、そろえて入れるか、どちらも入れないかのどちらかにします。
入れなければ、通話はありません。
片方だけだと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。
通話にはログインの3つも要ります。
入れたあとも、管理画面で通話と文字起こしを止められます（→ [通話と文字起こしを止める](/operate/admin#通話と文字起こしを止める)）。
Axeのビルドから確かめるまでの手順は、[通話を使えるようにする](/server/voice)にあります。

1. Cloudflareのダッシュボードでアカウントを選び、**Realtime**の**Serverless SFU**を開いて、アプリを作ります。
2. 作ったアプリの**App ID**と**App Secret**を控えます。
3. App IDを`REALTIME_SFU_APP_ID`に、App Secretを`REALTIME_SFU_APP_SECRET`に入れ、デプロイし直します。Cloudflare版では[値の置き場所](#値の置き場所)のとおりWorkerのシークレットに、Vercel版では[値を変える](#値を変える)のとおり種類を**Secret**にして入れます。

TURNは、参加者の回線からSFUへ声が直接届かないときに、声を中継します。
入れなくても、通話はSTUNで動きます。
使うときは、CloudflareのダッシュボードのRealtimeでTURNのキーを作り、キーのIDを`REALTIME_TURN_KEY_ID`に、APIトークンを`REALTIME_TURN_KEY_API_TOKEN`に入れます。
2つは、そろえて入れます。
APIトークンはキーを作ったときにしか見られないので、そのときに控えます。

確かめるときは、公開したAxeと部屋のサーバーで、2つのブラウザから同じ部屋に入ります。
GMとPLのどちらも声を上げて、互いに聞こえれば、通話は動いています。
費用は[費用と上限](/operate/costs#通話と文字起こし)にあります。

### 文字起こし

GMが入れているあいだ、部屋のサーバーが通話の声を文字にして、GMの選んだタブに発言として書きます（→ [通話と文字起こし](/server/#通話と文字起こし)）。
試験中の機能です。
[通話](#通話)の2つを入れたうえで、`TRANSCRIPTION_MINUTES_PER_DAY`に1以上の整数を入れたときだけ使えます。Vercel版では、Workers AIの2つも要ります。
入れないか`0`なら、文字起こしはありません。

`TRANSCRIPTION_MINUTES_PER_DAY`は、1つの部屋で1日（UTC）に文字にする声の長さを、分で書きます（例：`240`）。
GMとPLのAxeは、話の切れ目で区切った声を部屋のサーバーに送ります。部屋のサーバーは送られてきた声（話していたところと、その前後の短い無音）の長さを数え、使い切ると、その部屋の文字起こしはその日のうちは止まります。
整数でないと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。

声を文字にするのは、Workers AIのWhisper（`@cf/openai/whisper-large-v3-turbo`）です。
Cloudflare版は`wrangler.jsonc`の`AI`のバインディングで使うので、ほかに設定は要りません。
Vercel版はCloudflareのアカウントのWorkers AIをAPIで使います。SFUのアプリを作ったのと同じアカウントでかまいません。

1. Cloudflareのダッシュボードでアカウントを選び、**Workers AI**のページを開きます。
2. **Use REST API**を選び、**Create a Workers AI API Token**を押します。入っている内容を確かめて、**Create API Token**を押します。
3. **Copy API Token**を押して、APIトークンを控えます。APIトークンは作ったときにしか見られません。
4. 同じ画面の**Get Account ID**にある**Account ID**を控えます。
5. Account IDを`WORKERS_AI_ACCOUNT_ID`に、APIトークンを`WORKERS_AI_API_TOKEN`に、[値を変える](#値を変える)のとおり種類を**Secret**にして入れ、デプロイし直します。

2つは、そろえて入れます。片方だけだと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返します。
APIトークンを自分で作るときは、権限に`Workers AI - Read`と`Workers AI - Edit`を付けます。

- Workers AIの1日の無料の分は、アカウントのすべての部屋で分け合います。無料のプランで使い切ると、文字にするのに3回続けて失敗して、文字起こしが止まります。目安は[費用と上限](/operate/costs#通話と文字起こし)にあります。
- 手元で試すときも、送った声はWorkers AIで数えられます。Cloudflare版の`npm run dev`はWorkers AIにつながないので、[手元で動かす](#手元で動かす)のとおり`npx wrangler dev`で起こします。

確かめるときは、公開したAxeと部屋のサーバーで、通話を確かめたあと、GMがタブを選んで文字起こしを入れます。
話して少し黙ると、数秒でそのタブに、話した人の名前で発言が書かれます。

## Cloudflare版

### 値の置き場所

Cloudflare版の設定は、2つの場所に分かれています。

| 設定                                                                                                                                                                                                                                                                                                                                              | 置き場所                 | 変えかた                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------ |
| `ACCESS_CONTROL_ALLOW_ORIGIN`、`ROOM_RETENTION_HOURS`                                                                                                                                                                                                                                                                                             | `wrangler.jsonc`の`vars` | 複製したリポジトリの`wrangler.jsonc`を書き換える |
| `DISCORD_CLIENT_ID`、`DISCORD_CLIENT_SECRET`、`SESSION_SECRET`、`ADMIN_DISCORD_IDS`、`ADMIN_PASSKEY_RESET`、`ADMIN_WEBHOOK_URL`、`ADMIN_STORAGE_ALERT_GB`、`ROOM_STORAGE_LIMIT_MB`、`KEPT_ROOM_DAYS`、`KEPT_ROOM_LIMIT`、`KEPT_ROOMS_PER_ACCOUNT`、`VAPID_PUBLIC_KEY`、`VAPID_PRIVATE_KEY`、`VAPID_SUBJECT`、`ADMIN_CONTACT_URL`、`REALTIME_SFU_APP_ID`、`REALTIME_SFU_APP_SECRET`、`REALTIME_TURN_KEY_ID`、`REALTIME_TURN_KEY_API_TOKEN`、`TRANSCRIPTION_MINUTES_PER_DAY` | Workerのシークレット     | Cloudflareのダッシュボードで書き換える           |

`wrangler.jsonc`に書いた値は、デプロイのたびにWorkerの設定を上書きします。
Deployボタンで置いたときは、複製したリポジトリに変更が入るたびにデプロイし直すので、`ACCESS_CONTROL_ALLOW_ORIGIN`は`wrangler.jsonc`の側で書き換えます（→ [Cloudflareに置く](/server/cloudflare#_10-originの設定を確かめる)）。
`wrangler.jsonc`の既定の`http://localhost:4200`は、Axeを手元で開発するときのものです。

シークレットを変えるときは、次のようにします。

1. ダッシュボードの**Workers & Pages**からWorkerを開き、**Settings**の**Variables and Secrets**を開きます。
2. 変えたいシークレットの**Edit**を押し、新しい値を入れます。足すときは**Add**を押し、種類を**Secret**にして、名前と値を入れます。
3. **Deploy**を押します。押すまで、変更は反映されません。

シークレットの値は、保存したあとは画面で見られません。
デプロイし直しても消えません。

このリポジトリのCIからデプロイするときは、`ACCESS_CONTROL_ALLOW_ORIGIN`もGitHubのSecretから入れ、同じ名前のWorkerのシークレットで`wrangler.jsonc`の値を置き換えます（→ [自分のリポジトリから自動でデプロイする](/operate/auto-deploy)）。

### バインディング

Workerが使うCloudflareの資源です。
`wrangler.jsonc`に書いてあり、最初のデプロイで作られます。

| 名前             | 種類             | 内容                                                                                                                                                                   |
| ---------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ASSETS`         | R2バケット       | 部屋ごとの画像と音声の置き場。名前は書かず、最初のデプロイで「<Workerの名前>-assets」が作られる。Deployボタンで置いたときは、画面で付けた名前が`bucket_name`に書かれる |
| `ROOMS`          | Durable Object   | 部屋ごとに1つ（`RoomDurableObject`）。名前は部屋の鍵                                                                                                                   |
| `LOBBY`          | Durable Object   | 部屋の一覧（`LobbyDurableObject`）。Workerに1つ                                                                                                                        |
| `ACCOUNTS`       | Durable Object   | ログインした人ごとに1つ（`AccountDurableObject`）。名前は`discord:<ID>`                                                                                                |
| `MODERATION`     | Durable Object   | 運営する人のBANと記録（`ModerationDurableObject`）。Workerに1つ（→ [管理画面とBAN](/operate/admin)）                                                                   |
| `UPLOAD_LIMITER` | レート制限       | 新しく置くPUTと、部屋のアセットを消すDELETEを、送信元ごとに合わせて1分100件まで                                                                                        |
| `READ_LIMITER`   | レート制限       | R2を読むGETとHEAD、部屋の一覧、鍵で1つ引く部屋、部屋のアセットの一覧を、送信元ごとに合わせて1分600件まで                                                               |
| `ROOM_LIMITER`   | レート制限       | 部屋を作る・削除する・部屋に入るのを、送信元ごとに合わせて1分30回まで                                                                                                  |
| `AUTH_LIMITER`   | レート制限       | Discordから戻るのと、トークンの発行・更新、ログアウトを、送信元ごとに合わせて1分60回まで                                                                               |
| `METRICS`        | Analytics Engine | 部屋で起きたことを書くデータセット`udonarium_axe_rooms`（→ [部屋の記録](/operate/#部屋の記録)）                                                                        |
| `AI`             | Workers AI       | 文字起こしで声を文字にする（→ [文字起こし](#文字起こし)）                                                                                                              |

- Durable Objectsは、SQLiteに状態を置く種類です。クラスの名前を変えたり消したりするときは、`migrations`に新しい`tag`を足します（今ある`tag`は書き換えません）。
- 部屋のフレームのgzip、パスワードのハッシュ、トークンの署名に`node:zlib`と`node:crypto`を使うので、`compatibility_flags`に`nodejs_compat`を入れています。

### レート制限を変える

`wrangler.jsonc`の`ratelimits`の`simple.limit`を書き換えます。
`period`（数える期間の秒数）は、Cloudflareの決まりで`10`か`60`しか選べません。

```jsonc
{
  "name": "UPLOAD_LIMITER",
  "namespace_id": "1001",
  "simple": { "limit": 100, "period": 60 },
}
```

- **送信元**は、IPv4ならアドレス、IPv6なら先頭の/64で数えます。IPv6の利用者は/64を丸ごと持っていることが多く、アドレスを替えるだけで別人として数えられるのを防ぐためです。
- **すでに置いてあるもの**へのPUTは数えません。部屋に入ったAxeが、手元の画像と音声をまとめて確かめに来るためです。
- **データセンターのキャッシュ**から返したGETとHEADは数えません。
- Cloudflareのレート制限は、データセンターごとに数えます。
- `namespace_id`は同じアカウントのWorkerで共有されますが、数えるときの鍵に受けたホスト名を付けるので、同じアカウントに置いた別のWorkerとは混ざりません。

### 手元で動かす

```sh
cd apps/cloudflare
npm ci
cp .dev.vars.example .dev.vars   # ログインの3つを書く
npm run dev                      # http://localhost:8787
```

管理画面も試すときは、`.dev.vars`の`ADMIN_DISCORD_IDS`の行の頭の`#`を外して自分のDiscordのユーザーIDを書き、DiscordのアプリのRedirectsに`http://localhost:8787/admin/login/callback`を足してから、`http://localhost:8787/admin`を開きます（→ [管理画面とBAN](/operate/admin)）。
通話を試すときは、`.dev.vars`の`REALTIME_SFU_APP_ID`と`REALTIME_SFU_APP_SECRET`の行の頭の`#`を外して、SFUのアプリの値を書きます（→ [通話](#通話)）。
`npm run dev`は、Cloudflareにつながずに手元だけで動かします（`--local`）。
文字起こしも試すときは、`TRANSCRIPTION_MINUTES_PER_DAY`の行の頭の`#`も外して分を書き（例：`2`）、`npm run dev`の代わりに`npx wrangler dev`で起こします（→ [文字起こし](#文字起こし)）。
Workers AIのバインディングだけが、`npx wrangler login`でログインしたアカウントにつながります。部屋と画像と音声は手元に置いたままです。
`.dev.vars`は、Gitに入らないようにしてあります。

## Vercel版

### 項目

共通の項目に加えて、次のものを読みます。
Vercelのプロジェクトの**Environment Variables**で足したり変えたりします。

| 名前                    | 必須 | 既定値 | 内容                                                                                                                      |
| ----------------------- | :--: | ------ | ------------------------------------------------------------------------------------------------------------------------- |
| `REDIS_URL`             |  ○   | —      | 部屋・一覧・アカウントを置くRedis。無ければ`KV_URL`を読む（Vercel MarketplaceのRedisが入れる名前）                        |
| `BLOB_STORE_ID`         |  ※   | —      | 部屋の画像と音声を置くVercel Blobのストア（private）のID。Vercelの上では、これで読み書きする                              |
| `BLOB_READ_WRITE_TOKEN` |  ※   | —      | 同じストアの鍵。Vercelの外で動かすときは、こちらを入れる                                                                  |
| `ROOM_SOCKET_SECONDS`   |      | `280`  | 部屋のWebSocketを、部屋のサーバーから閉じてつなぎ直してもらうまでの秒数（60以上）                                         |
| `REDIS_KEY_PREFIX`      |      | `axe:` | Redisのキーの頭。1つのRedisを、別のデプロイと分けて使うときに替える                                                       |
| `CRON_SECRET`           |      | —      | 掃除（`/internal/sweep`）と通知（`/internal/notices`）を呼べる鍵。入れると、Vercel Cronのほかからは呼べなくなる。入れないときは、掃除は12時間に1回まで |
| `BLOB_LOCAL_DIR`        |      | —      | 手元で試すときに、画像と音声をこのディレクトリに置く。Vercelの上では使えない                                              |
| `WORKERS_AI_ACCOUNT_ID` |      | —      | 文字起こしでWorkers AIを使うCloudflareのアカウントのID（→ [文字起こし](#文字起こし)）                                     |
| `WORKERS_AI_API_TOKEN`  |      | —      | 同じアカウントのWorkers AIを使えるAPIトークン                                                                             |

- ※のBlobの2つは、どちらかがあれば足ります。ストアをプロジェクトにつなぐと、Vercelが`BLOB_STORE_ID`を入れます。
- ログインの3つを入れたら、RedisとBlobのストアも要ります。どれかが無い、または形が違うと、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返し、足りない設定の名前をFunctionのログに出します。

### `ROOM_SOCKET_SECONDS`

Vercelは、Functionの最大実行時間（無料のプランは300秒）でWebSocketを切ります。
そうなる前に、部屋のサーバーが自分から閉じて、Axeにすぐつなぎ直してもらいます（close code `1012`、reason `rotate`）。
席は15秒のあいだ残しておくので、ほかの人には、出たことも入ったことも見えません。
有料のプランで`vercel.json`の`maxDuration`を延ばしたときは、これも合わせて延ばせます（`maxDuration`より20秒ほど短くします）。

### 値を変える

環境変数を足す・直す操作と、そのあとにデプロイし直す操作は、SkyWay版のVercel版と同じです（→ [SkyWay版の設定項目](/skyway/configuration#値を変える)）。
`DISCORD_CLIENT_SECRET`や`SESSION_SECRET`のような秘密の値は、種類を**Secret**にします。
環境変数を変えても、デプロイし直すまでは反映されません。

### 掃除の鍵を入れる（任意）

時間が過ぎた部屋と、消し残した画像や音声を消す掃除は、`vercel.json`に書いたVercel Cronが1日1回呼びます（`/internal/sweep`）。
`ADMIN_STORAGE_ALERT_GB`を入れていれば、掃除のあとに置き場所の使用量も数えます（→ [`ADMIN_STORAGE_ALERT_GB`](/server/configuration#admin-storage-alert-gb)）。
環境変数`CRON_SECRET`に乱数を入れておくと、Vercel Cronのほかからは呼べなくなります。
入れないときは、だれでも呼べるので、掃除は12時間に1回までです。それより早く呼ばれると、掃除せずに`429`を返します。

1. `SESSION_SECRET`と同じ方法で、乱数を作ります（→ [Vercelに置く](/server/vercel#_5-session-secret-を作る)）。`SESSION_SECRET`とは別のものにします。
2. 左のサイドバーの**Environment Variables**で、**Name**を`CRON_SECRET`、**Value**を作った乱数にし、種類を**Secret**にして**Save**を押します。
3. 上の[値を変える](#値を変える)のとおりデプロイし直します。

### 通知の遅れを縮める（任意）

Vercel版は、部屋にだれもいないあいだ、その部屋のために動くものがありません。
そのため、時間で送る[置き卓の通知](#置き卓の通知)は、だれかが部屋の一覧を開いたり部屋に入ったりしたときか、1日1回のVercel Cronのときに送ります。
手番や秘話のように、部屋にいる人が起こした通知は、すぐに届きます。

遅れを縮めるには、`https://<部屋のサーバー>/internal/notices`を、外の定期実行のサービスから1分ごとなどに`GET`で呼びます。
先に、上の[掃除の鍵を入れる](#掃除の鍵を入れる-任意)のとおり`CRON_SECRET`を入れ、呼ぶときに`Authorization: Bearer <CRON_SECRETの値>`のヘッダーを付けます。
鍵を入れていないときは、だれでも呼べるので、50秒に1回までです。それより早く呼ばれると`429`を返します。

Vercelの有料のプラン（Pro）なら、`vercel.json`の`crons`に次の1つを足しても、1分ごとに呼べます。

```json
{ "path": "/internal/notices", "schedule": "* * * * *" }
```

無料のプラン（Hobby）のVercel Cronは1日1回までで、これを足すとデプロイに失敗します。
また、`vercel.json`を書き換えると、[更新のワークフロー](/operate/update#pull-requestになるとき)が毎回Pull Requestで止まります。
1分ごとに呼ぶと、1か月に約4万3千回のFunctionの呼び出しと、同じ数ほどのRedisのコマンドを使います。

### SkyWayのトークン発行と一緒に置く

同じプロジェクトに`SKYWAY_APP_ID`と`SKYWAY_SECRET`も入れれば、SkyWay版のトークン発行も受け持ちます。
別々のプロジェクトに分けても構いません。
環境変数の足しかたは、上の[値を変える](#値を変える)のとおりです。

### 独自ドメインで公開する

自分のドメインで公開するときは、プロジェクトの**Settings**の**Domains**から足します。
足したあとは、次の3つをそろえて新しいドメインに変えます。

- Axeの`backend.url`
- Discordのアプリに登録した戻り先のURL（新しいドメインのものを足す）
- 確かめるときに開くURL

Discordの戻り先は、Axeの`backend.url`と同じドメインで登録します。
ドメインが違うと、Discordが`Invalid OAuth2 redirect_uri`を出して、ログインできません。

### 手元で動かす

部屋のサーバーは、`vercel dev`ではWebSocketが通らないことがあるので、Vercelの上と同じNodeのサーバーを立てます。
Redisは`compose.yml`で立てられます。

```sh
cd apps/vercel
npm ci
docker compose up -d redis
npm run serve   # .env.local を読んで http://localhost:3000 で待つ（PORT で変えられる）
```

`.env.local`には、たとえば次のように書きます。

```sh
ACCESS_CONTROL_ALLOW_ORIGIN=http://localhost:4200
DISCORD_CLIENT_ID=...
DISCORD_CLIENT_SECRET=...
SESSION_SECRET=...
ADMIN_DISCORD_IDS=...
REDIS_URL=redis://localhost:6379
BLOB_LOCAL_DIR=.blob
```

`ADMIN_DISCORD_IDS`を書き、DiscordのアプリのRedirectsに`http://localhost:3000/admin/login/callback`を足せば、`http://localhost:3000/admin`で管理画面を開けます。
通話を試すときは、`REALTIME_SFU_APP_ID`と`REALTIME_SFU_APP_SECRET`も書きます（→ [通話](#通話)）。
文字起こしも試すときは、`TRANSCRIPTION_MINUTES_PER_DAY`とWorkers AIの2つも書きます（→ [文字起こし](#文字起こし)）。手元でも、送った声はWorkers AIで数えられます。

`BLOB_LOCAL_DIR`に置くときは、1回の`PUT`で種類ごとの上限まで置けます（Blobへ直接上げる流れは使いません）。
`.env`と`.env.local`は、Gitに入らないようにしてあります。
