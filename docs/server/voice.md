# 通話を使えるようにする

置いてある部屋のサーバー（Cloudflare版かVercel版）で、Axeの通話と文字起こしを使えるようにする手順です。
通話では、部屋の人と声で話せます。
文字起こしは、通話で話した声を部屋のサーバーが文字にして、GMが選んだチャットのタブに書く機能です。
Axeのビルドを含めて、1時間ほどかかります。

準備から、2つのブラウザで声が届くのを確かめるところまでを、このページに順に書いています。
文字起こしを使わないときは、手順4と、手順5の文字起こしの行を飛ばします。

::: warning 試験中の機能です
通話と文字起こしは試験中の機能です。
通常配布しているAxeのzip（`axe_1.89.0.zip`など）には、通話が入っていません。
使うときは、Axeを通話入りでソースからビルドします（手順1）。
:::

::: info SkyWay版で使うとき
SkyWay版の部屋では、参加者どうしが直接声を送るので、トークン発行サーバーの設定は要りません。
手順1でAxeを通話入りでビルドし、手順7のとおり置き直せば使えます。`config.json`は、いま置いてあるものの中身をそのまま写します。
文字起こしはSkyWay版にはありません。
:::

::: info 画面の言葉
CloudflareとVercelのボタンやメニューの名前は、英語の表示で書きます。
日本語の表示にしているときは、対応する日本語の名前を探してください。
:::

## 0. 用意するもの

- 置いてあって、部屋に入れる部屋のサーバー（[Cloudflareに置く](/server/cloudflare)か[Vercelに置く](/server/vercel)のとおりに置いたもの）
- Cloudflareのアカウント。Cloudflare版では部屋のサーバーを置いたアカウントを使います。Vercel版でも声はCloudflare RealtimeのSFUを通るので、Cloudflareのアカウントが要ります
- Node.js 26とGitが入ったパソコン（Axeをビルドするため）
- いま置いてあるAxeの`assets/config.json`（Axeを置き直すときに写します）
- マイクの付いたパソコンと、声を確かめるためのブラウザ2つ

部屋のサーバーとAxeは一緒に新しくします。
部屋のサーバーをv1.10.0にすると、v1.89.0より前のAxeはその部屋のサーバーに入れません。反対に、v1.89.0のAxeはv1.9.1以前の部屋のサーバーに入れません。
手順6と手順7は卓を遊んでいないあいだに続けて行います。

## 1. 通話入りのAxeをビルドする

部屋のサーバーを新しくしたらすぐにAxeを置き直せるように、先にAxeをビルドしておきます。

1. ターミナルを開きます。Windowsではスタートボタンを押し、`PowerShell`と打って、出てきた**Windows PowerShell**を開きます。MacではSpotlight（`command`＋スペース）で`ターミナル`と打ち、**ターミナル**を開きます。
2. [AxeのReleases](https://github.com/Xelltis/udonarium_axe/releases)で、いちばん新しい版の番号を確かめます。v1.89.0以降を使います。
3. 次のコマンドを1行ずつ貼り付けて、Enterキー（Macではreturnキー）を押します。`v1.89.0`は、2で確かめた版にします。

   ```sh
   git clone https://github.com/Xelltis/udonarium_axe.git
   cd udonarium_axe
   git checkout v1.89.0
   npm ci
   npm run build:experimental
   ```

4. `git checkout`のあとに`detached HEAD`と出ますが、そのままで構いません。`npm ci`はビルドに使う部品を取ってくるので、数分かかります。
5. `npm run build:experimental`の途中に、`[check-experimental-voice]`で始まって`found`で終わる行が出れば、通話が入っています。
6. 終わると、`udonarium_axe`フォルダの中の`dist`フォルダに、`axe_1.89.0_experimental-voice.zip`ができます。
7. このzipを展開します。展開したフォルダが手順7で置くAxeです。

## 2. SFUのアプリを作る

通話の声はCloudflare RealtimeのSFUを通って部屋の人に届きます。
SFUのアプリを1つ作り、その鍵を部屋のサーバーに入れます。

1. [Cloudflareのダッシュボード](https://dash.cloudflare.com/)で、アカウントを選びます。
2. **Realtime**の**Serverless SFU**を開きます。
3. アプリを作ります。名前はあとで見分けられるもの（例：`udonarium-axe-voice`）にします。
4. 作ったアプリの**App ID**と**App Secret**を控えます。

**App Secret**は秘密の値です。人に見せたり、チャットに貼ったりしないでください（→ [秘密の値の扱い](/guide/prepare#秘密の値の扱い)）。

## 3. TURNのキーを作る（任意）

TURNは、参加者の回線からSFUへ声が直接届かないときに、声を中継します。
入れなくても通話はSTUNで動くので、使わないときは手順4へ進みます。

1. ダッシュボードで、**Realtime**の**TURN Server**を開きます。
2. TURNのキーを作ります。
3. キーのIDとAPIトークンを控えます。

APIトークンはキーを作ったときにしか見られません。
控え忘れたときは、キーを作り直します。

## 4. Workers AIのAPIトークンを作る（Vercel版で文字起こしを使うときだけ）

文字起こしは声をWorkers AIのWhisperに送って文字にします。
Cloudflare版はWorkerのAIのバインディングで使うので、この手順は要りません。手順5へ進みます。
Vercel版はCloudflareのアカウントのWorkers AIをAPIで使うので、APIトークンを作ります。SFUのアプリを作ったのと同じアカウントで構いません。

1. Cloudflareのダッシュボードでアカウントを選び、**Workers AI**のページを開きます。
2. **Use REST API**を選び、**Create a Workers AI API Token**を押します。
3. 入っている内容を確かめて、**Create API Token**を押します。
4. **Copy API Token**を押して、APIトークンを控えます。APIトークンは作ったときにしか見られません。
5. 同じ画面の**Get Account ID**にある**Account ID**を控えます。

APIトークンを自分で作るときは、権限に`Workers AI - Read`と`Workers AI - Edit`を付けます。

## 5. 部屋のサーバーに設定を入れる

手順2〜4で控えた値を、部屋のサーバーに入れます。
入れるのは、次の表のうち、使うものの行です。

| 名前                            | 入れるもの                     | 入れるとき                     |
| ------------------------------- | ------------------------------ | ------------------------------ |
| `REALTIME_SFU_APP_ID`           | 手順2のApp ID                  | いつも                         |
| `REALTIME_SFU_APP_SECRET`       | 手順2のApp Secret              | いつも                         |
| `REALTIME_TURN_KEY_ID`          | 手順3のキーのID                | TURNを使うとき                 |
| `REALTIME_TURN_KEY_API_TOKEN`   | 手順3のAPIトークン             | TURNを使うとき                 |
| `TRANSCRIPTION_MINUTES_PER_DAY` | 1つの部屋が1日に文字にできる分 | 文字起こしを使うとき           |
| `WORKERS_AI_ACCOUNT_ID`         | 手順4のAccount ID              | Vercel版で文字起こしを使うとき |
| `WORKERS_AI_API_TOKEN`          | 手順4のAPIトークン             | Vercel版で文字起こしを使うとき |

- `REALTIME_SFU_APP_ID`と`REALTIME_SFU_APP_SECRET`、`REALTIME_TURN_KEY_ID`と`REALTIME_TURN_KEY_API_TOKEN`、`WORKERS_AI_ACCOUNT_ID`と`WORKERS_AI_API_TOKEN`は、それぞれ組にして入れます。片方だけだと、設定の誤りとして、部屋のサーバーのすべてのリクエストに`500 config-invalid`を返し、部屋に入れなくなります。
- `TRANSCRIPTION_MINUTES_PER_DAY`は、1つの部屋で1日（UTC）に文字にする声の長さを、分の整数で書きます（例：`240`）。使い切ると、その部屋の文字起こしはその日のうちは止まります。整数でないと、やはり`500 config-invalid`になります。
- 文字起こしはSFUの2つがあるときだけ使えます。Vercel版ではWorkers AIの2つも要ります。足りないときは誤りにはならず、文字起こしが無いだけです。
- Workers AIの1日の無料の分（Whisperで約214分）は、アカウントのすべての部屋で分け合います。無料のプランで使い切ると、その日のうちは（UTCの0時まで）文字起こしが失敗して止まります（→ [費用と上限](/operate/costs#通話と文字起こし)）。
- 値はコピーして貼り付けます。前後に空白や改行が入らないように気をつけてください。

### Cloudflare版

1. ダッシュボードの**Workers & Pages**から、部屋のサーバーのWorkerを開きます。
2. **Settings**の**Variables and Secrets**を開きます。
3. **Add**を押し、種類を**Secret**にして、表の名前と値を入れます。入れるものごとに繰り返します。
4. **Deploy**を押します。押すまで、入れた値は使われません。

シークレットはデプロイし直しても消えません。
部屋のサーバーがまだv1.10.0より前でも、入れておいて構いません。手順6で新しくしたときに使われます。

### Vercel版

1. [Vercelのダッシュボード](https://vercel.com/dashboard)で、部屋のサーバーのプロジェクトを開きます。
2. 左のサイドバーの**Environment Variables**を開きます。
3. 変数を足すボタンを押します。「Add Environment Variable」の画面が出ます。
4. **Key**に表の名前を、**Value**に値を入れ、**Type**を**Secret**にします。
5. **Environments**は最初のままにして、**Save**を押します。入れるものごとに、3から繰り返します。

環境変数は次のデプロイから使われます。
手順6で新しい版にするとデプロイし直すので、ここではデプロイし直さなくて構いません。
部屋のサーバーがすでにv1.10.0以降で手順6を飛ばすときは、[値を変える](/skyway/configuration#値を変える)のとおりデプロイし直します。

## 6. 部屋のサーバーを新しい版にする

通話には部屋のサーバーのv1.10.0以降が要ります。
自分のリポジトリの`.github/udonarium-axe-backend-version`に書いてある版が、いまの版です。
v1.10.0以降なら、この手順は飛ばします。

1. 自分のリポジトリの**Actions**のタブを開きます。
2. 左の一覧から、**サーバーを新しい版にする**を選びます。
3. 右の**Run workflow**を押します。版を入れる欄は空のままにして、緑の**Run workflow**を押します。
4. 一覧に実行が1つ出ます。緑のチェックが付くまで待ちます（1分ほど）。
5. 続いて、CloudflareかVercelが自動でデプロイし直します。数分待ちます。
6. ブラウザで部屋のサーバーのURLを開き、置いたときと同じ`{"message":"Hello …"}`が出るかを確かめます。

更新のワークフローを入れていないときや、手元から置いたときは、[新しい版にする](/operate/update)のとおりに上げます。
ここから手順7を終えるまでは、前の版のAxeでは部屋に入れません。

## 7. Axeを置き直す

手順1で展開したフォルダを、いま置いてあるAxeと置き換えます。

1. 展開したフォルダの`assets/config.json`を、テキストエディターで開きます。中身はSkyWay版のひな形です。
2. いま置いてあるAxeの`config.json`の中身を写します。`transport`は`"server"`に、`backend.url`は部屋のサーバーのURLにします（→ [Axeの設定（config.json）](/guide/client-config#サーバー版のとき)）。
3. 展開したフォルダを、いまのAxeと同じ場所に置き直します。Cloudflare Pagesに置いているときは、初めてのときと同じコマンドで上げます。

   ```sh
   npx wrangler pages deploy <展開したフォルダ> --project-name <プロジェクトの名前> --branch main
   ```

4. AxeのURLを開いて、読み込み直します。ブラウザのタブに出るページの題が「Udonarium Axe 1.89.0」のように新しい版の番号になっていれば、置き換わっています。

Cloudflare Pages以外の置き場所（レンタルサーバー、Amazon S3）での置き直しかたは、Axeの利用ガイドの[更新するとき](https://xelltis.github.io/udonarium_axe/guide/update)にあります。

## 8. 確かめる

2つのブラウザで同じ部屋に入り、声が届くかを確かめます。
1つ目はGMとして、2つ目はもう1つのDiscordのアカウントでログインしたPLか、ログインしない見学として入ります。見学は聞くだけです。

1. 1つ目のブラウザでAxeを開き、Discordでログインして部屋を作ります。
2. 2つ目のブラウザで、同じ部屋に入ります。
3. 部屋に入ると、画面の右上に「通話」の札が出ます（入る前のロビーには出ません）。どちらのブラウザでも、この札を押し、通話のパネルの［通話に参加］を押します。
4. GMとPLは、初めて参加するときにブラウザがマイクを使ってよいかを聞くので、許可します。
5. 1つ目のブラウザで話し、2つ目のブラウザで聞こえれば、通話は動いています。2つ目がPLなら、反対向きも確かめます。

文字起こしを入れたときは、続けて確かめます。

1. 1つ目のブラウザ（GM）で、通話のパネルの下のほうにある「GMの設定」の**文字起こし**を入れます。**出すタブ**は最初の「新しく「通話」タブを作る」のままで構いません。
2. 話して、少し黙ります。
3. 数秒で、「通話」タブに、話した人の名前で発言が書かれれば、文字起こしは動いています。
4. 確かめ終えたら、**文字起こし**を切ります。

管理画面を使っているときは、「設定」の「通話と文字起こし」で、入れたものを選べるようになっているかも確かめられます（→ [通話と文字起こしを止める](/operate/admin#通話と文字起こしを止める)）。

右上に「通話」の札が出ないときや、声が届かないときは、[サーバー版で困ったとき](/server/troubleshooting#通話と文字起こし)を見ます。

## 9. プライバシーポリシーを直す

身内の外にも開いているときは、通話と文字起こしのことをプライバシーポリシーに足します。
[プライバシーポリシーのひな形](/operate/privacy-template)の〔通話を使うとき〕〔文字起こしを使うとき〕のところを、使うものに合わせて写します。
これで、通話を使えるようにする作業は終わりです。

## 使えるようにしたあと

- 参加者に使いかたを伝える：Axeのマニュアルの[通話](https://xelltis.github.io/udonarium_axe/manual/voice-call)
- 費用を見積もる：[費用と上限](/operate/costs#通話と文字起こし)
- 通話や文字起こしをいったん止める：[通話と文字起こしを止める](/operate/admin#通話と文字起こしを止める)
- 設定の意味を知る：[設定項目の通話](/server/configuration#通話)と[文字起こし](/server/configuration#文字起こし)
- うまくいかない：[サーバー版で困ったとき](/server/troubleshooting#通話と文字起こし)

通話をやめるときは、手順5で入れた設定を消して、デプロイし直します。
`REALTIME_SFU_APP_ID`と`REALTIME_SFU_APP_SECRET`が無ければ、通話はありません。
