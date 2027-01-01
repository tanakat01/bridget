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
- **棋譜 / Replay** — 現在の対局、AI対局例、論文の局面、読み込んだJSONを1手ずつ再生できます。表示中の局面で黒白それぞれに残っている駒が分かります。「立体」で積み重なりを確認できます。 Step through the current game, a sample game, the research example or an imported JSON record. See both players' remaining pieces at the selected move. Select **3D** to inspect the stacked pieces.
- **検討 / Analyze** — 対局や棋譜で表示中の局面から、約15秒の探索で候補手を最大5つ調べられます。候補手やAIの推奨手を指したり、自分で駒を置いたりすると、元の手順と並んで変化が保存されます。 From the displayed play or replay position, run a roughly 15-second analysis with up to five candidate lines. Play a candidate, the engine's recommendation, or a manual move to add a branch alongside the original line.
- **定跡 / Book** — 長時間探索の定跡から候補手を選び、盤上で先の局面を確認できます。「1手戻る」や着手一覧から分岐を選び直せます。探索値は定跡作成時の値、伝播値は子局面の評価を反映した値で、どちらも黒視点です。 Choose a candidate from the long-search book to advance the board. Go back or select a move in the line to explore a different branch. Search scores come from the original analysis. Backed-up scores incorporate later positions. Both use Black's perspective.

AIはブラウザのWeb Worker内で動きます。同梱のRust/WebAssemblyエンジンを使い、Wasmを読み込めない場合はJavaScript版に切り替わります。

The browser runs the bundled Rust/WebAssembly engine in a Web Worker and falls back to the JavaScript engine if Wasm cannot load. The browser and CLI share the rules and record validation.

盤の下のグラフに、黒AIと白AIが着手を決めた探索の評価値を別々の折れ線で表示します。両方とも黒視点で、プラスは黒有利、マイナスは白有利です。白抜きは定跡、ひし形は証明済みの結果です。着手を選ぶと、探索の推定値と検証で分かった勝敗を確認できます。保存したJSON棋譜にも評価値と確認済みの勝敗範囲が含まれます。

The chart below the board plots a separate line for each AI from Black's perspective. Hollow points are book moves and diamonds are proven results. Select a move to see the search estimate and any verified outcome. Saved JSON records include scores and verified outcome bounds.

探索で負けと評価した手どうしでは、相手が最短で勝つ応手を選ぶと仮定し、その場合でも終局までの手数が長い手を優先します。定跡で負けと評価された手を選んだ場合も、着手前に探索します。

Among moves scored as losses, the engine prefers the move that delays defeat the longest against the opponent's fastest winning replies. If the book suggests a move scored as a loss, the engine searches the position before playing.

「長い」「特に長い」では、人間対AIでもAI対AIでも、長時間の自己対局研究で調べた局面の定跡を先に参照します。「特に長い」で探索する場合は最大約55秒を使い、最後まで読み切った深さの結果を使います。合法手が1つだけの場合や、全応手確認で短い勝ち筋が証明できた場合は早く着手します。思考中は対局画面に経過秒数が表示されます。

Deep and Very Deep check the long-search book first in human vs AI and AI vs AI games. When Very Deep searches, it uses up to about 55 seconds and returns the last fully completed depth. The AI can play sooner when it has only one legal move or verifies a short forced win against every reply. The game displays elapsed time during the search.

「長い」では最大15秒で反復深化し、探索中の経過秒数を表示します。定跡や短い勝ち筋がある局面では早く着手できます。

Deep uses iterative deepening for up to 15 seconds and displays the elapsed search time. The AI can move earlier when it finds a book move or a short forced win.

「長い」「特に長い」と定跡生成では、選択探索が勝敗を推定したときに、持ち時間の約3割を目安に全合法手を対象とする検証に移ります。反証が見つかれば勝ち推定を確定扱いしません。負けを避ける手が証明できれば、その手を選べます。探索が早く終わった場合は残り時間を検証に使います。

Deep, Very Deep and book generation reserve about 30% of the time when selective search reports a win or loss. Verification includes every legal reply and looks for counterexamples or a move that can avoid loss. Early finishes leave more time for verification.

Web版は、残り駒が両者合計6個以下の終盤と、直近2手の棋譜で手番側の勝ちが証明されている局面でも、推定値にかかわらず検証に時間を確保します。その場合は、勝ちが証明された定跡手をすぐ指せます。それ以外の定跡手は探索の候補として使います。

In the browser, verification also gets time in any endgame with at most six pieces left in total and when either of the last two recorded moves proves a win for the side to move. This applies regardless of the new selective score. In these positions a proven winning book move can be played immediately, and other book moves serve as search hints.

検討中は、現在探索している最初の着手とその候補番号、その手の前回の評価、直近で読み終えた手の評価を表示します。候補手の一覧は深さごとに更新します。枝刈りで得た評価の上限・下限はその旨を表示し、評価は黒視点にそろえます。

Live analysis reports the root move being searched, its score from the previous depth when available, and the most recent root result. The MultiPV list updates after each completed depth. Bounds are labeled and scores use Black's perspective. [Stockfish UCI progress fields](https://github.com/official-stockfish/Stockfish/wiki/UCI-%26-Commands)

検討モードでは、長時間定跡の候補を最大5手まで「定跡手」と表示します。候補を選ぶとその手を指せます。検討でも同じ手を読んだ場合は、探索値と定跡の値を同じ行に表示します。

Analysis adds up to five playable moves labeled Book move from the long-search book. When analysis also finds a book move, its live score and book score appear on the same row.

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

新規対局のAIは評価モデル `tempo-20261213` を使います。「標準」の探索幅は18で、ほかの設定では各設定の探索幅を使います。棋譜の `settings.aiModel` にモデルIDを記録し、保存済み対局の再開時にはそのモデルを読み込みます。

New games use the `tempo-20261213` evaluation model for both AI seats. Standard search has width 18, and the other levels use their configured widths. The record stores the model ID in `settings.aiModel`, so older games can resume with their original model.

### 手番を考慮した評価関数 / Side-to-move evaluation

Rust/WasmとJavaScriptの両方で、探索先の盤面特徴を葉の手番側から評価します。そこに手番の基本点と、配置済みピースの割合、手番側と相手側それぞれの架橋の近さに応じた補正を加えます。終局や即勝ちの判定には勝敗の値を使います。グラフには着手時の探索が返した値を保存します。

旧モデルで同じ局面を4手と5手まで読み、評価差の半分を学習の目標値としました。局面による補正の特徴量には、保存棋譜を4手・5手進めた局面の平均を使いました。予備対局を踏まえ、同梱モデルでは局面に依存する係数を学習時の4分の1に抑えました。

Both Rust/Wasm and JavaScript score search leaves from the perspective of the side to move. The evaluation adds a tempo term with a constant and interactions for the fraction of pieces placed and each side's proximity to a bridge. Terminal positions and immediate wins retain their outcome scores. The graph stores the score returned by the move search.

The fit used half the old model's score difference between depths four and five as its target. The interaction inputs were averaged over the positions four and five plies later in each saved game. The bundled model scales the three interaction coefficients to one quarter of the fitted values, following preliminary matches.

次の表は、学習に使わず、両モデルで所定の深さに達した非勝敗評価の局面での平均絶対差です。探索幅22で10手と11手の両方に到達した局面は、350万ノードの上限で12局面中1局面でした。

The table reports mean absolute differences on held-out positions with completed, non-decisive scores at both depths for both models. At width 22, only one of twelve positions qualified for the depth 10–11 comparison under a 3.5 million node cap.

| 深さ / Depths | 探索幅 / Width | 比較できた局面 / Matched positions | 旧モデル / Old | 新モデル / New |
| --- | ---: | ---: | ---: | ---: |
| 4・5 | 18 | 199 / 224 | 104.0 | 16.6 |
| 6・7 | 22 | 55 / 72 | 100.6 | 23.9 |
| 10・11 | 10 | 13 / 18 | 91.2 | 27.7 |

別の序盤から先後を入れ替えて旧モデルと対局させると、引き分けを0.5点とした対局スコアは「標準」相当の448局で49.6%（ペア単位の95%区間は48.0〜51.1%）、「長い」相当の240局で48.3%（46.3〜50.0%）でした。探索幅とノード上限を両モデルで揃えました。

In paired games from separate openings, with the same widths and node limits, the new model scored 49.6% in 448 games at Standard settings (paired 95% interval 48.0–51.1%) and 48.3% in 240 at Deep settings (46.3–50.0%), counting draws as half a point.

```sh
node research/tempo-study.mjs fit --archive research/runs/training-20261211/games \
  --engine /path/to/baseline.wasm --out research/runs/tempo-fit --samples 224 --interaction-scale 0.25
```

表の手番モデルの計測には、次節の選択探索を導入する前のWasmを使いました。The tempo fit and table above used the Wasm build from before selective search.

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

### Rust版の選択探索 / Selective search in Rust

反復深化で、置換表に探索深さ、最善手、評価の確定値・下限・上限を保存します。置換表の手と、根から同じ手数の局面で枝刈りに成功したキラー手を優先します。後順位の静かな手は狭い評価窓で短く読み、上位候補を上回りそうなら所定の深さで読み直します。探索末端付近で合法手や架橋への応手が2手以下に絞られるときは、1経路につき1手まで延長します。

着手を展開する局面で相手に次の一手での架橋がある場合、静的評価で候補手を絞る前に全合法手から防御手を調べます。着手によって新しい架橋が可能になる場合も確認し、実際に即勝ちを防ぐ手には候補数の上限や後順位手の短縮を適用しません。

ヌルムーブ枝刈りは、双方に十分な残り駒があり、相手に即座の架橋がない局面の狭い窓で試します。仮パスの探索で枝刈りできそうな場合、実際の合法手を短い深さで調べて再確認します。仮パス、再確認、通常探索は置換表で区別します。

Iterative deepening retains depth, the best move and exact, lower or upper score bounds in a transposition table. It searches table moves and killer moves first. Late quiet moves receive a reduced search with a narrow window and are re-searched at full depth if they can improve the score. Near the horizon, a forced pass or at most two legal or bridge-defending replies can extend a line by one ply.

Before expanding a position with an opponent's immediate bridge threat, the engine checks every legal reply before static move selection. A candidate defense is checked for any new bridge threat it creates. Replies that prevent an immediate win are exempt from the candidate cap and late-move reductions.

The engine tries null-move pruning at narrow-window nodes when both players have sufficient reserves and the opponent has no immediate bridge. A promising probe requires confirmation at reduced depth using legal moves. The transposition table keeps null probes, verification and ordinary search separate. The verification is a pruning heuristic. [Verified Null-Move Pruning](https://arxiv.org/abs/0808.1125)

同じ評価モデルで42局面を比較しました。両版が7手読みを完了して通常の評価値を返した15局面では、総ノード数が1,552,934から807,162に減りました。16,000ノードで比較できた15局面の平均完了深さは4.93手から5.47手に伸び、新版が8局面でより深く読みました。1秒の時間上限で比較できた13局面では、平均が6.38手から6.77手に伸びました。先後を入れ替えた対局での新版のスコアは標準相当の256局で55.5%、長い設定相当の192局で49.2%、1手120msの144局で53.1%でした。

On a 42-position suite with the same evaluation model, both engines completed depth seven with ordinary scores on 15 positions. The total node count on those positions fell from 1,552,934 to 807,162. With a 16,000-node cap, average completed depth increased from 4.93 to 5.47 on 15 comparable positions, with eight reaching greater depth. At one second, average depth increased from 6.38 to 6.77 on 13 comparable positions. In color-swapped matches the new engine scored 55.5% in 256 games at Standard settings, 49.2% in 192 games at Deep settings, and 53.1% in 144 games with a 120 ms limit.

```sh
node research/benchmark-rust.mjs --only selective --baseline /path/to/baseline.wasm \
  --rounds 1 --depth 7 --nodes 350000 --width 22
```

### Wasmの性能計測 / Profile Wasm search

ベンチマークの探索には、空盤、論文の棋譜、固定乱数種で生成した対局の計42局面を使います。「標準」の探索幅18、上限3,600ノード・6手読みで、時計を固定します。同じ探索手順のビルドを高速化した場合は、着手、評価値、読みの深さ、探索ノード数および `perft` の結果の一致を確かめたうえで速度を計測できます。探索手順を変えたビルドの比較には、前節の `--only selective` を使います。

AMD Ryzen Threadripper 2990WXの1コア上でNode.js 18を使った9回の計測では、中央値が `perft(1)` で119.7msから27.4ms、`perft(2)` で51.0msから13.9ms、固定ノード探索で3.45秒から0.61秒に短縮されました。変更前の探索では連結距離が約60%、合法手生成が約21%のCPUサンプルを占めました。

The benchmark uses 42 fixed positions and a constant clock. For builds using the same search algorithm, it checks the returned moves, scores, depths, node counts and `perft` results before timing the engines in alternating order. Use `--only selective` to compare different search algorithms. In nine runs on one AMD Ryzen Threadripper 2990WX core under Node.js 18, medians fell from 119.7 ms to 27.4 ms for `perft(1)`, from 51.0 ms to 13.9 ms for `perft(2)`, and from 3.45 s to 0.61 s for fixed-node search.

```sh
node research/benchmark-rust.mjs
node research/benchmark-rust.mjs --engine /tmp/bridget-after-bitboards.wasm \
  --baseline /tmp/bridget-before.wasm --rounds 9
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

新規のAI対AIでは、最初の4手に `web/books/opening-tempo-v2.json` を使います。盤面の8対称で局面を共有し、着手は正規化した座標で保存します。参照時に対局の向きへ戻します。4手読みの評価が最上位候補から6点以内の手を最大4つ収録し、評価が高い手ほど選ばれやすくしています。配布版には21局面あり、初手は対称性を除いて4候補、4手目までの進行は22通りです。棋譜の乱数種 `seed` と `settings.openingBook` によって、再開時にも同じ条件で定跡手を選びます。「長い」「特に長い」では長時間定跡を優先して参照します。

ビルド済みのWasmと同梱の評価モデルから定跡を再生成できます。空盤では対称性を除いた全候補を読み、それ以降は通常探索の選択手と静的評価の上位候補を合わせて最大48手を読みます。

For the first four plies of new AI vs AI games, the app samples up to four book moves whose four-ply scores are within six points of the top candidate. Better-scoring moves get more weight. The book shares positions across the board's eight symmetries and maps moves back to the current board. It contains 21 positions, four symmetry-distinct first moves and 22 possible four-ply lines. The record stores the random seed and book ID. Deep and Very Deep check the long-search book first. Rebuild the small book with the command below.

```sh
node research/build-book.mjs
```

### 対称性とMultiPV / Symmetry and MultiPV

Rustの置換表は盤面の8対称で評価と境界を共有します。対角反転は3段のマスク付きビット交換、上下反転はバイト順の反転で処理します。高さと最上面の色で正規化し、手番と残り駒をキーに含めます。着手IDは起動時に用意した変換表で正規化・逆変換します。 [8×8 bit-matrix transpose](https://docs.rs/hakmem/latest/src/hakmem/permute.rs.html)

The Rust transposition table shares search bounds across all eight board symmetries. Its canonical key includes the height and color planes, side to move and piece reserves. Diagonal transpose uses three masked bit swaps. A precomputed move map converts stored moves back to the board's orientation.

Wasmの `chooseMove` に `multiPV` を指定すると、最大16本の対称性の異なる候補を、最後まで読めた反復の深さで返します。各 `lines` 要素は初手 `move`、手番側視点の `score`、合法な手順 `pv` を持ちます。`preferredMoves` で先に調べる候補を渡せます。時間指定の探索には `searchToDeadline: true` と `movetime` を使います。

Pass `multiPV` to Wasm `chooseMove` for up to 16 symmetry-distinct lines from the last completed iteration. Each line carries its first `move`, side-to-move `score` and playable `pv`. Pass `preferredMoves` to prioritize candidates. Timed MultiPV uses `searchToDeadline: true` and `movetime`.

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

### 長時間の定跡生成 / Long-running opening book study

Rust/Wasmで局面あたり最大55秒の自己対局を行い、完了した深さのMultiPVを評価付きで保存します。回転・反転で同じ局面を共有します。評価値は黒視点で、登録した子の評価を黒番で最大、白番で最小として親へ戻します。初期局面から伝播値が最良の手をたどり、最初の未解析局面を最大1ワーカーで優先して探索します。自己対局の分岐は手数を問わず敗者の未対局候補から選び、最良手との評価差と初期配置からの手数で展開順を決めます。 [竹内・天海論文 §4.5](https://www.nue.org/nue/nue-essays/nue-essays/Bridget-programming.pdf#page=8) · [Lincke, Drop-out expansion](https://doi.org/10.1007/3-540-45579-5_5)

The Rust/Wasm engine spends up to 55 seconds per new position and keeps MultiPV results from the same completed depth. Rotations and reflections share a position entry. Scores are from Black's perspective, and minimax backs up the recorded child scores. One worker can prioritize the first unanalyzed position on the current principal variation from the initial position. Finished games trigger further self-play from the losing side's unplayed candidates at any ply, prioritizing small score gaps and positions close to the start. [BRIDGET paper §4.5 (Japanese)](https://www.nue.org/nue/nue-essays/nue-essays/Bridget-programming.pdf#page=8) · [Lincke's opening-book paper](https://doi.org/10.1007/3-540-45579-5_5)

```sh
sh engine-rs/build-web.sh
python3 research/long-book.py research/runs/new-book --workers 28 --millis 55000 --seconds 36000 \
  --multipv 6 --previous-book research/runs/old-book/book.sqlite
node research/long-book-report.mjs research/runs/new-book
```

`book.sqlite` の `positions` に、選択探索の推定値 `score`、推定値を伝播した `backed`、証明済みの勝敗範囲 `lower`・`upper`、検証の記録 `proof` を保存します。たとえば推定値が+20,000のままでも、引き分けを証明すると勝敗範囲は `[0,0]` になります。`edges` は候補手と対局回数、`jobs` は棋譜と進行中の手順を保持します。`status.json` を約1分ごとに更新し、停止時に完了棋譜を `games.jsonl` へ出力します。同じ実行ディレクトリ、コード、探索条件で期限内に再開できます。

`--previous-book` は旧DBを読み取り専用で開き、正規化キーで対応する局面から候補手を探します。新しい探索ではそれらを先に読み、評価、PV、勝敗の証明範囲は新DBに記録します。`edges.pv` の手順は親局面と同じ対称変換を適用した座標で保存します。

The SQLite database stores raw scores and backed-up values in `positions`, candidate moves in `edges`, and games or checkpoints in `jobs`. The runner refreshes `status.json` about once per minute and writes completed games to `games.jsonl` on exit. The report command uses the `sqlite3` CLI to check database integrity, replays the completed games, and writes `report.json`. Resuming with the same directory, code, and search settings preserves the original deadline. Only terminal results, independently checked tactics, and exact search bounds can tighten `lower` and `upper`. A matching interval at the empty board stops the run early.

The optional `--previous-book` opens the old SQLite database read-only and prioritizes legal candidates matched by canonical position. The new run recomputes scores, PVs and proof bounds. Each `edges.pv` line uses the same orientation as its canonical parent.

Web版では `web/books/long-book-20261214/` を駒の配置数ごとに読み込みます。定跡手の選択には証明済みの勝敗範囲と子局面から伝播した評価を使い、グラフには着手時に保存されたMultiPVの探索値と深さを表示します。探索値が未記録の候補は、定跡ビューアーの探索値欄を「—」と表示します。公開版の収録数と研究の終了時刻または取得時刻はマニフェストで確認できます。 [定跡マニフェスト](web/books/long-book-20261214/manifest.json)

The Web app loads the study book one piece-count shard at a time. It ranks moves using proven bounds and backed-up evaluations, and plots the stored MultiPV search score and depth. The explorer displays a dash in the Search column when no search score was recorded. The manifest records the published position count and the study's completion or checkpoint time. [Book manifest](web/books/long-book-20261214/manifest.json)

```sh
node research/export-study-book.mjs /path/to/verified-study
```

## ルールと棋譜 / Rules and game records

- GPCC 2026年版の8×8正方形、2D連結、外周採点を採用します。盤の最上段が同色で上下左右につながれば連結し、東西または南北の対辺に達すると勝ちです。 [GPCC 2026年出題](https://prosym.org/gpcc/gpcc26.htm#g2)
- 黒を先手、外周の同数を引き分けとします。外周の4隅は各1マスとして数えます。置けない側は強制パスし、相手が置いたあとに合法手を調べ直します。両者とも置けなくなった局面で外周を採点します。
- 棋譜の形式は `bridget-game`、版は `1`、ルールIDは `gpcc-2026` です。着手・パスの列が盤面を再現する原本です。結果や外周の数が記録されている場合は、再計算した値との一致を検証します。
- 論文付録の棋譜は16手分の途中局面です。図の盤面、持ち駒、各時点の合法手数を照合しました。論文のステイルメイト採点は盤全体を使うため、元の採点規則は棋譜の出典に記載しています。 [竹内・天海論文のルールと棋譜](https://www.nue.org/nue/nue-essays/nue-essays/Bridget-programming.pdf)

- The GPCC 2026 rules use an 8×8 board, orthogonal connections visible from above, and border scoring when both players are unable to move. Black starts, corners are counted once, and an equal border count is a draw. [GPCC 2026 problem statement (Japanese)](https://prosym.org/gpcc/gpcc26.htm#g2)
- Game records use the `bridget-game` format, version `1`, and the `gpcc-2026` rules ID. The move and pass list reconstructs the position. Recorded outcomes or border scores are checked against the reconstructed game.
- The bundled research example transcribes the 16-ply game from 竹内郁雄 and 天海良治, Appendix 2. Its source metadata records the paper's full-board scoring convention. [Programming paper and game record (Japanese)](https://www.nue.org/nue/nue-essays/nue-essays/Bridget-programming.pdf)
