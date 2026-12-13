# BRIDGET

GPCC 2026年版の立体連結ゲーム BRIDGET の実装です。AIとの対局、AI同士の対局の観戦、保存した棋譜の再生ができます。

Play the GPCC 2026 version of BRIDGET, a stacking and connection game. Challenge the AI, watch two AI players compete, or replay a saved game.

[対局 / Play](https://tanakat01.github.io/bridget/) · [English game](https://tanakat01.github.io/bridget/?lang=en) · [遊び方 / How to play](https://tanakat01.github.io/bridget/guide.html)

上のリンクは GitHub Pages で公開後に利用できます。 / These links become available once the GitHub Pages site is deployed.

## ブラウザで遊ぶ / Play in a browser

プロジェクトのルートで静的HTTPサーバーを起動し、ブラウザで `http://127.0.0.1:8000/` を開きます。

To run locally, serve the app over HTTP from the repository root and open `http://127.0.0.1:8000/`. Use `?lang=en` for the English interface or open `/guide.html` for the bilingual guide.

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory web
```

- **人間対AI / Human vs AI** — 駒を選び、盤の緑の点を押します。左右のボタンで向きを選び、「この向きで置く」で着手します。盤の数字は各列の高さです。 Pick a piece, select a green marker, use the arrows to choose an orientation, and select **Place piece**. The numbers show column heights.
- **AI対AI / AI vs AI** — 序盤は定跡から選びます。黒と白に異なる探索の長さを指定でき、対局を一時停止したり、途中の棋譜を保存したりできます。 The opening book varies the first moves. Set either AI's search level, pause the game, or save the game in progress.
- **棋譜 / Replay** — 現在の対局、AI対局例、論文の局面、読み込んだJSONを1手ずつ再生できます。「立体」で積み重なりを確認できます。 Step through the current game, a sample game, the research example or an imported JSON record. Select **3D** to inspect the stacked pieces.

AIはブラウザのWeb Worker内で動きます。同梱のRust/WebAssemblyエンジンを使い、Wasmを読み込めない場合はJavaScript版に切り替わります。

The browser runs the bundled Rust/WebAssembly engine in a Web Worker and falls back to the JavaScript engine if Wasm cannot load. The browser and CLI share the rules and record validation.

盤の下のグラフに、黒AIと白AIが着手を決めた探索の評価値を別々の折れ線で表示します。両方とも黒視点で、プラスは黒有利、マイナスは白有利です。白抜きの点は定跡作成時の探索値、上下端のひし形は勝ちを示す探索値です。人間が着手した手や、探索値が得られなかった手には点がありません。保存したJSON棋譜にも評価値が含まれ、再生中はグラフから着手を選べます。

The chart below the board plots a separate line for each AI's search scores. Both lines are shown from Black's perspective. Positive values favor Black and negative values favor White. Hollow points show the searches used to build the opening book. Diamonds at the top or bottom indicate the engine's win score. Human moves and moves without a search score have no point. Saved JSON records include the scores, and selecting a move on the chart seeks to that move during replay.

探索の「特に長い」は、1手につき約55秒を使って読みを深めます。残り駒で可能な手数まで探索し、時間切れの際は最後まで読み切った深さの結果を使います。定跡の手は先に調べる候補として使います。合法手が1つだけの場合や、探索とは別の全応手確認で短い勝ち筋が証明できた場合は早く着手します。思考中は対局画面に経過秒数が表示されます。

Very deep searches for about 55 seconds per move. It deepens the search up to the possible moves left in the game and uses the last fully completed depth when time runs out. A book move is tried first as a candidate. The AI can play sooner when it has only one legal move or verifies a short forced win against every reply. The game displays elapsed time during the search.

## GitHub Pagesで公開 / Deploy to GitHub Pages

1. `tanakat01/bridget` を空の公開リポジトリとして作成し、このソース一式を `main` ブランチへプッシュします。 / Create an empty public repository named `tanakat01/bridget` and push these files to `main`.
2. リポジトリの **Settings → Pages → Build and deployment → Source** で **GitHub Actions** を選びます。 / Set the Pages source to **GitHub Actions**. [GitHubの設定ガイド / GitHub setup guide](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
3. **Actions → Deploy BRIDGET to GitHub Pages → Run workflow** で `main` から実行します。以降は `main` の更新でテストと公開が自動実行されます。 / Run **Deploy BRIDGET to GitHub Pages** on `main` from the Actions tab. Subsequent pushes to `main` run tests and deploy automatically.

同梱のワークフローは `web/` だけをサイトとして公開します。ソースリポジトリにはRust、CLI、テスト、モデル・定跡・棋譜、調査用スクリプトも含みます。 / The workflow deploys only `web/` to the site. The source repository also includes the Rust engine, CLI, tests, bundled data, and research scripts. [公開ワークフロー / Deployment workflow](.github/workflows/pages.yml)

ZIPから始める場合は、展開したフォルダ内で以下を実行します。 / If starting from the ZIP, run these commands in the extracted folder after creating the empty repository.

```sh
git init -b main
git add .
git commit -m "Publish BRIDGET"
git remote add origin https://github.com/tanakat01/bridget.git
git push -u origin main
```

## 開発と実験 / Development and experiments

新しく開始する対局では、検証済みモデル `improvement-20261211` を両方のAI席で使います。探索の「標準」では検証時の探索幅18を使い、ほかの設定ではそれぞれの探索幅を使います。使用モデルは棋譜の `settings.aiModel` に記録します。更新前に着手済みの対局を再開すると、従来のモデルで続けられます。

New games use the `improvement-20261211` evaluation model for both AI seats. Standard search has width 18, and the other levels use their configured widths. The record stores the model ID in `settings.aiModel`, so older games can resume with their original model.

### Rustエンジンの再ビルド / Rebuild the Rust engine

```sh
rustup target add wasm32-unknown-unknown
sh engine-rs/build-web.sh
cargo test --manifest-path engine-rs/Cargo.toml --locked
node --test bridget.test.mjs
node research/compare-wasm.mjs --pairs 64 --millis 140 --workers 6
node research/compare-wasm.mjs --pairs 64 --millis 1600 --seed 10741000 --workers 6
```

Rustのビルド時に、Node.jsでブラウザ版と共通の着手カタログを生成します。Wasmはカタログの指紋を照合し、返された着手の合法性はブラウザ側でも検査します。

The build uses Node.js to generate the same move catalog as the browser. The Wasm loader verifies the catalog fingerprint, and the browser checks the legality of each move the engine returns.

「標準」のWasm探索は上限3,600ノード・6手読みで、1手あたりの思考時間の上限は従来どおり1.6秒です。`ryzen0` 上で同じ評価モデルを使い、先後を交代させた128局では、Wasm版が84勝1分43敗でした。引き分けを0.5点とした対局スコアは66.0%で、初期局面のペアを単位とした95%区間は59.4〜73.0%でした。別の初期局面で1手140msを上限とした128局では92勝36敗でした。実測値は端末と局面に依存します。

Standard Wasm search uses up to 3,600 nodes and six plies, with a 1.6-second limit per move. Against the JavaScript engine using the same evaluation model and alternating colors from each opening, it scored 84 wins, one draw and 43 losses in 128 games. With draws worth half a point, the score was 66.0% with a paired 95% interval of 59.4–73.0%. A separate set of 128 games with a 140 ms limit yielded 92 wins and 36 losses. Timings depend on the device and the position.

### Wasmの性能計測 / Profile Wasm search

ベンチマークの探索には、空盤、論文の棋譜、固定乱数種で生成した対局の計42局面を使います。「標準」の探索幅18、上限3,600ノード・6手読みで、時計を固定します。旧版も指定すると、着手、評価値、読みの深さ、探索ノード数および `perft` の結果が一致することを確認し、同一プロセスで交互に計測します。

AMD Ryzen Threadripper 2990WXの1コア上でNode.js 18を使った9回の計測では、中央値が `perft(1)` で119.7msから27.4ms、`perft(2)` で51.0msから13.9ms、固定ノード探索で3.45秒から0.61秒に短縮されました。変更前の探索では連結距離が約60%、合法手生成が約21%のCPUサンプルを占めました。

The benchmark uses 42 fixed positions and a constant clock. With a baseline binary, it checks the returned moves, scores, depths, node counts, and `perft` results before timing both engines in alternating order. In nine runs on one AMD Ryzen Threadripper 2990WX core under Node.js 18, medians fell from 119.7 ms to 27.4 ms for `perft(1)`, from 51.0 ms to 13.9 ms for `perft(2)`, and from 3.45 s to 0.61 s for fixed-node search.

```sh
node research/benchmark-rust.mjs
node research/benchmark-rust.mjs --baseline /tmp/bridget-before.wasm --rounds 9
```

プロファイルには関数名を残したビルドを使用します。以下のコマンドは配布用Wasmを更新せず、Node.jsのCPUサンプリング結果を `/tmp` に出力します。

The following commands build a copy with function names and write a Node.js CPU profile to `/tmp`.

```sh
CARGO_PROFILE_RELEASE_STRIP=none CARGO_TARGET_DIR=/tmp/bridget-profile-target \
  cargo build --manifest-path engine-rs/Cargo.toml --locked --release --target wasm32-unknown-unknown
node --cpu-prof --cpu-prof-dir=/tmp research/benchmark-rust.mjs --only search \
  --engine /tmp/bridget-profile-target/wasm32-unknown-unknown/release/bridget_engine.wasm
```

### AI対AIの定跡 / AI opening book

新規のAI対AIでは、最初の4手を `web/books/opening-v1.json` から選びます。4手読みの評価が最上位候補から6点以内の手を最大4つ収録し、評価が高い手ほど選ばれやすくしています。配布版には21局面があり、初手は回転・反転が一致するものをまとめて4候補、最初の4手の進行は9通りです。棋譜に保存する乱数種 `seed` と `settings.openingBook` を使い、再開時も同じ条件で定跡手を選びます。5手目から、または定跡を使えない局面では、選択した探索の長さで通常のAIが着手します。

ビルド済みのWasmと同梱の評価モデルから定跡を再生成できます。空盤では対称性を除いた全候補を読み、それ以降は通常探索の選択手と静的評価の上位候補を合わせて最大48手を読みます。

For the first four plies of new AI vs AI games, the app samples up to four book moves per position whose four-ply scores are within six points of the top candidate. Better-scoring moves get more weight. The bundled book spans 21 positions, with four distinct first moves up to rotation and reflection and nine possible four-ply lines. The record stores the random seed and book ID. Rebuild the book from the bundled Wasm and evaluation model with the command below.

```sh
node research/build-book.mjs
```

## CLI / コマンドライン

Node.js 18以降で実行します。

Run the CLI with Node.js 18 or later.

```sh
node --test bridget.test.mjs
node bridget.mjs perft 2
node bridget.mjs match --nodes 450 --seed 57 --opening 2 --out game.json
node bridget.mjs verify game.json
```

`perft 2` の期待値は `1591832` です。初手は1,345通り、盤の回転・反転をまとめると174通りです。初手の対称性を利用して照合した3手分の着手列は1,655,829,348通りです。`match` で指定した `--opening 2` は、乱数種から生成した最初の2着手を両エンジンに共通の開始局面として使います。

`perft 2` returns `1591832`. The 1,345 legal first moves reduce to 174 up to rotation and reflection. Three-ply enumeration gives 1,655,829,348 move sequences. `match --opening 2` generates the same two opening moves for both engines from the seed.

### エンジンを操作する / Text protocol

`node bridget.mjs gtp` は標準入出力で動作します。応答は成功時 `=`、失敗時 `?` で始まり、空行で終わります。`genmove` は応答を返すと同時にエンジン内の局面も更新します。対局管理側は着手を検査し、受理した着手をもう一方のエンジンの `play` に渡します。

`node bridget.mjs gtp` reads standard input and writes to standard output. Responses start with `=` for success or `?` for an error and end with an empty line. `genmove` returns a move and updates the engine's position. Match controllers can validate the move and forward it to the other engine with `play`.

```text
1 protocol_version
2 new_game gpcc-2026
3 play B O@d4.1,e4.1,d5.1,e5.1
4 genmove W nodes 450
5 showboard
6 quit
```

トークンは駒種と4立方体の座標で構成します。列は `a`〜`h`、行は `1`〜`8`、ピリオドの後ろは下から数えた段です。強制パスのトークンは `pass` です。`genmove W movetime 1000` で時間上限も指定できます。

A move token consists of a piece type and four cube coordinates. Files are `a`–`h`, ranks are `1`–`8`, and the number after the dot is the height from the bottom. The forced-pass token is `pass`. Use `genmove W movetime 1000` for a time limit in milliseconds.

### 学習と比較 / Training and comparison

```sh
node bridget.mjs train --games 100 --seed 56000 --out model.json
node bridget.mjs train --games 400 --seed 56000 --archive research/runs/training/games --out larger-model.json
node bridget.mjs bench model.json --pairs 30 --seed 380000
node bridget.mjs match --black-model model.json --out comparison.json
```

`train` は基準AIの自己対戦から局面と対局結果を集め、基準の重みへの正則化を加えたロジスティック回帰で評価関数を学習します。`--archive` を指定すると完了した対局が1局ずつ保存され、同じ条件で再実行すると保存済みの局を使います。`bench` は同じ初期手順から先後を入れ替えて対戦し、勝・分・敗と初期手順のペア単位で計算した区間を出します。`match` では黒と白それぞれのモデルを指定できます。

`train` fits a regularized logistic regression to self-play positions and game results. `--archive` saves completed games for reuse. `bench` alternates colors from each opening and reports wins, draws, losses, and a paired interval. `match` accepts a separate model for each side.

### 長時間の棋力改善 / Longer training runs

```sh
node research/improve.mjs research/runs/improvement research/runs/training/games --seconds 36000 --workers 6
```

保存済みの棋譜から全局共通と局面段階別の評価関数を学習します。探索幅、対辺への経路を優先する候補手の並べ方、評価の重みを変え、先後を交代させた対戦で候補を絞ります。最終評価はそれまで使っていない初期局面で、固定ノード予算と固定時間の両方で行います。進捗と対戦結果は逐次保存されます。

最終候補の `candidate.json` は `match --black-model` や `bench` で使えます。両方の最終評価で対局スコアの95%区間が0.5を上回った場合に `model.json` も出力されます。判断と対局結果は `recommendation.json` に保存します。

Web版に同梱した `web/models/improvement-20261211.json` の最終評価では、基準AIに対する450ノードの480局で295勝6分179敗、1手140msの320局で183勝1分136敗でした。引き分けを0.5点とした対局スコアはそれぞれ62.1%と57.3%でした。両方の評価で初期局面のペアを単位とする95%区間が0.5を上回りました。

The improvement script varies search width, ordering bias toward connecting routes, and evaluation weights. Its final evaluation uses fresh openings under both node and time limits. It writes a candidate model, progress, and a recommendation, and promotes a model only when both paired 95% intervals are above 50%. The bundled model scored 62.1% in 480 games at 450 nodes and 57.3% in 320 games at 140 ms per move against the reference AI.

### 厳密探索と証明 / Exact search and proofs

```sh
node bridget.mjs solve --nodes 25000 --millis 5000
node bridget.mjs solve web/games/sample.json 24 --nodes 100000
node bridget.mjs solve web/games/sample.json 24 --method dfpn --nodes 100000
node bridget.mjs mate web/games/paper.json --out proof.json
node bridget.mjs verify-proof web/games/paper.json proof.json
```

`solve` の `value` は手番側から見た勝ち `1`、引き分け `0`、負け `-1` です。探索予算内に決まらなければ `status` は `unknown` となり、判明した範囲を `lower` と `upper` で返します。既定は2つの閾値を同じ置換表で探索するミニマックス法です。`--method dfpn` で深さ優先証明数探索を使えます。両者とも盤の対称性を利用します。空盤は既定方式で50万局面を調べても勝敗が確定していません。

`mate` は現在の手番と次の自分の手番までに勝てるかを調べます。勝ちが証明できると、相手の全合法応手と対応する勝ち手を記録できます。`verify-proof` は合法手を再生成して、漏れなく勝ちを返せることを確かめます。論文付録の16手目の局面は `L@e1.1,f1.1,f1.2,f1.3` で黒が勝ちを強制でき、証明は相手の328通りの応手を網羅します。 [竹内・天海論文の付録2](https://www.nue.org/nue/nue-essays/nue-essays/Bridget-programming.pdf#page=11)

`solve` reports `1`, `0` or `-1` from the side to move, or `unknown` with bounds when the budget runs out. Both the default minimax solver and `--method dfpn` use board symmetries. The value of the empty board remains undetermined. `mate` can produce a certificate of a win within two turns, and `verify-proof` checks every legal reply. In the paper's position after 16 plies, Black can force a win with `L@e1.1,f1.1,f1.2,f1.3` against all 328 replies. [Programming paper, Appendix 2 (Japanese)](https://www.nue.org/nue/nue-essays/nue-essays/Bridget-programming.pdf#page=11)

### 長時間の初手探索 / Longer opening search

```sh
node research/openings.mjs research/runs/openings --seconds 15600 --workers 4
```

初手を回転・反転で174種類にまとめ、各着手後の局面を複数ワーカーで解きます。進捗は `status.json`、各探索の結果は `openings/` に保存します。各結果は白番から見た勝敗範囲で、`status.json` の `black` は空盤から黒が最善の初手を選ぶ場合の範囲です。探索量は使った手法の作業量を合算した値です。中断後は、同じコードと出力先で再開すると完了済みの探索が省略され、途中打ち切りで得た範囲も再利用します。SSH切断後も動かす場合は、リモートの tmux セッションで実行します。

The script searches the 174 symmetry classes of first moves in parallel and resumes from saved results. Per-opening bounds in `openings/` are from White's perspective. The `black` bounds in `status.json` are from the empty board with Black to play.

## ルールと棋譜 / Rules and game records

- GPCC 2026年版の8×8正方形、2D連結、外周採点を採用します。盤の最上段が同色で上下左右につながれば連結し、東西または南北の対辺に達すると勝ちです。 [GPCC 2026年出題](https://prosym.org/gpcc/gpcc26.htm#g2)
- 黒を先手、外周の同数を引き分けとします。外周の4隅は各1マスとして数えます。置けない側は強制パスし、相手が置いたあとに合法手を調べ直します。両者とも置けなくなった局面で外周を採点します。
- 棋譜の形式は `bridget-game`、版は `1`、ルールIDは `gpcc-2026` です。着手・パスの列が盤面を再現する原本です。結果や外周の数が記録されている場合は、再計算した値との一致を検証します。
- 論文付録の棋譜は16手分の途中局面です。図の盤面、持ち駒、各時点の合法手数を照合しました。論文のステイルメイト採点は盤全体を使うため、元の採点規則は棋譜の出典に記載しています。 [竹内・天海論文のルールと棋譜](https://www.nue.org/nue/nue-essays/nue-essays/Bridget-programming.pdf)

- The GPCC 2026 rules use an 8×8 board, orthogonal connections visible from above, and border scoring when both players are unable to move. Black starts, corners are counted once, and an equal border count is a draw. [GPCC 2026 problem statement (Japanese)](https://prosym.org/gpcc/gpcc26.htm#g2)
- Game records use the `bridget-game` format, version `1`, and the `gpcc-2026` rules ID. The move and pass list reconstructs the position. Recorded outcomes or border scores are checked against the reconstructed game.
- The bundled research example transcribes the 16-ply game from 竹内郁雄 and 天海良治, Appendix 2. Its source metadata records the paper's full-board scoring convention. [Programming paper and game record (Japanese)](https://www.nue.org/nue/nue-essays/nue-essays/Bridget-programming.pdf)
