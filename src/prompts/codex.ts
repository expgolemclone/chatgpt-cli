export const codexPrompts = [
  {
    id: 'strongest-opponent',
    topic: 'adoption',
    text: 'テストが乏しく機密コードの多い保守チームで, Codex導入に反対する理由と, 判断を変えるために必要な証拠を挙げてください.',
  },
  {
    id: 'future-postmortem',
    topic: 'adoption',
    text: 'Codex作成の正常系テストだけを確認し, 誤ったデータ移行を承認したという架空の障害を検証してください. 原因と再発防止策は何ですか.',
  },
  {
    id: 'blind-trial',
    topic: 'adoption',
    text: '人だけの作業とCodex併用を, 架空の小規模リポジトリで盲検比較したい. 課題, 採点, レビュー時間, 判断不能になる条件を設計してください.',
  },
  {
    id: 'half-day-hackathon',
    topic: 'adoption',
    text: '初学者二人向けにCodexの半日ハッカソンを企画してください. 架空の図書館CLIを題材に, テストと再挑戦を体験できる内容にしてください.',
  },
  {
    id: 'permission-escape-room',
    topic: 'adoption',
    text: 'Codexで小さな不具合の修正案を作るには, 読取, 書込, テスト, 通信などのどの権限が必要ですか. 人に許可を求める場面も示してください.',
  },
  {
    id: 'approval-court',
    topic: 'adoption',
    text: 'Codexの変更を人が承認した後に障害が起きました. 実装者, レビュアー, 情シスが確認できたことと, 次回の承認手順を整理してください.',
  },
  {
    id: 'exit-contract',
    topic: 'adoption',
    text: '一つの保守チームでCodexを四週間試します. レビュー負荷や費用を踏まえ, 継続, 中止, 判断保留の基準と撤退準備を提案してください.',
  },
  {
    id: 'secret-in-comments',
    topic: 'adoption',
    text: 'Codexに送る予定のコードに顧客名, ログに接続文字列がありました. 作業停止から影響確認, 再開判断までの対応を考えてください.',
  },
  {
    id: 'unused-tool',
    topic: 'adoption',
    text: 'Codex導入一か月後に利用が途絶えました. レビュー負荷や環境準備の手間を含め, 原因の仮説と安く確かめる方法を挙げてください.',
  },
  {
    id: 'do-not-automate',
    topic: 'adoption',
    text: '認証変更や本番DB移行などの開発作業を, 人だけで行うもの, Codexの提案を使うもの, 限定環境で自動化できるものに分けてください.',
  },
  {
    id: 'repository-map',
    topic: 'investigation',
    text: 'Codexがroutes.tsのcreateReservation呼び出しとstorage.tsのsaveを発見しました. 接続は未確認です. 次に確認する箇所を挙げてください.',
  },
  {
    id: 'flaky-midnight',
    topic: 'testing',
    text: '深夜だけ失敗するテストに対し, Codexは時刻の除外, 時計の固定, タイムゾーン調査を提案しました. 各案の妥当性と再現方法を比較してください.',
  },
  {
    id: 'ci-only-failure',
    topic: 'testing',
    text: 'Codexの調査ではローカルの逐次テストは成功, CIの並列テストは失敗しました. 原因を断定せず, 次の実験を優先順に提案してください.',
  },
  {
    id: 'small-fix-first',
    topic: 'testing',
    text: '空のCSVを0行にするため, Codexが全例外を捕まえて空配列を返す案を出しました. 問題を指摘し, 修正前後のテストを示してください.',
  },
  {
    id: 'path-boundary-review',
    topic: 'investigation',
    text: 'Codexが /tmp/out へのパスを文字列の前方一致で検証しました. /tmp/output/secret を反例に, 修正とテストを提案してください.',
  },
  {
    id: 'pagination-regression',
    topic: 'investigation',
    text: 'Codexが価格順の検索結果を調査中です. 1ページ目と2ページ目に同じ商品が出る原因を, 同額の商品やデータ更新も含めて切り分けてください.',
  },
  {
    id: 'review-generated-diff',
    topic: 'investigation',
    text: 'Codexの差分は数値検証を追加する一方, 保存失敗を成功扱いに変えました. 有益な変更と危険な変更を分けてレビューしてください.',
  },
  {
    id: 'tests-from-contract',
    topic: 'testing',
    text: '料金は12歳以下が500円, 13歳以上が1000円です. Codex向けに0, 11, 12, 13, 99の期待値と, 負数や小数の未定義部分を整理してください.',
  },
  {
    id: 'offline-test',
    topic: 'adoption',
    text: 'Codexにオフラインでテストを実行させたい. 外部サービスの代替, 契約の確認, 依存が不足した場合の停止条件を含む依頼文を作ってください.',
  },
  {
    id: 'migration-rehearsal',
    topic: 'adoption',
    text: 'Codexによる顧客テーブルへの項目追加を, 捨てられるDBで練習します. 移行前後と切り戻し後に確認する内容を整理してください.',
  },
  {
    id: 'safe-refactor',
    topic: 'testing',
    text: 'Codexのリファクタリングで現在時刻を一回ではなく二回読むようになりました. 日付境界への影響と, 時計を制御したテストを示してください.',
  },
  {
    id: 'dependency-removal',
    topic: 'testing',
    text: 'Codexが日付ライブラリを標準APIに置き換えました. タイムゾーン, 夏時間, ロケールの違いを検証する比較テストを設計してください.',
  },
  {
    id: 'dead-code-evidence',
    topic: 'investigation',
    text: '使われていない設定を削除する前に, Codexに静的参照, 動的読み込み, 外部利用を調べさせたい. 判断できない場合も含む依頼文を作ってください.',
  },
  {
    id: 'performance-measurement',
    topic: 'investigation',
    text: 'Codexの計測で一覧表示は2秒, DB問合せは101回でした. この情報だけでは分からないことと, N+1を確かめる次の計測を示してください.',
  },
  {
    id: 'read-only-incident',
    topic: 'investigation',
    text: '注文の二重登録をCodexに調査させたい. 個人情報を除いた架空の時系列だけを使い, 読取専用で原因候補と必要な証拠を整理する依頼文を作ってください.',
  },
  {
    id: 'accessible-dialog',
    topic: 'testing',
    text: 'Codexが作った削除確認画面で, フォーカスが背後に残り, Escapeで閉じるとページ先頭へ移動します. 問題と検証シナリオを示してください.',
  },
  {
    id: 'redacted-fixture',
    topic: 'adoption',
    text: '顧客名と接続情報を含むログをCodexに送らずに障害を再現したい. 失敗条件を保つ架空データへの置換と確認方法を提案してください.',
  },
  {
    id: 'lockfile-drift',
    topic: 'investigation',
    text: '依存定義とロックファイルが一致しません. Codexに差分と再現条件を調べさせ, 不要な更新を避ける依頼文を作ってください.',
  },
  {
    id: 'oversized-patch',
    topic: 'investigation',
    text: '一行の文言修正を頼んだCodexが多数のファイルを整形しました. 他の作業を消さずに必要な差分を切り分ける手順を示してください.',
  },
  {
    id: 'test-behavior',
    topic: 'testing',
    text: 'Codexのテストは内部関数を全てモックし, 公開APIの結果を確認していません. 買い物かごを例に, 振る舞いを検証するテストを提案してください.',
  },
  {
    id: 'feature-flag',
    topic: 'adoption',
    text: 'Codexに新しい検索方式の切り替えフラグを実装させます. オンとオフのテスト, 既定値, 切り戻し条件を含む依頼文を作ってください.',
  },
  {
    id: 'monorepo-scope',
    topic: 'adoption',
    text: 'モノレポの一つのCLIだけの引数処理をCodexに修正させたい. 関連テストと共通ライブラリへの影響を確認する依頼文を作ってください.',
  },
  {
    id: 'controlled-race',
    topic: 'testing',
    text: 'Codexの検索画面で入力A, 入力B, Bの応答, Aの応答の順に発生します. Bだけを表示する修正と, 応答順を制御するテストを示してください.',
  },
  {
    id: 'binary-parser',
    topic: 'testing',
    text: 'Codexが扱う形式は先頭2バイトがビッグエンディアンの本文長です. 00 00, 00 03 41, 00 02 41 42を解釈し, 不正入力のテストを示してください.',
  },
  {
    id: 'windows-paths',
    topic: 'testing',
    text: 'Windows向けCLIのパス処理をCodexに調べさせます. 空白, 大文字小文字, 相対パス, 別ドライブを一時領域で検証する課題を作ってください.',
  },
  {
    id: 'unicode-input',
    topic: 'testing',
    text: 'Codexが実装した文字数制限で, éとeに結合アクセントを付けた文字の結果が違います. バイト, スカラー値, 書記素の違いと仕様の確認事項を示してください.',
  },
  {
    id: 'backup-restore',
    topic: 'testing',
    text: 'Codexに一時ディレクトリでバックアップと復元をテストさせたい. 内容の比較と破損時の失敗を含む依頼文を作ってください.',
  },
  {
    id: 'logging-secrets',
    topic: 'adoption',
    text: 'Codexの障害ログに状態コード, 要求ID, Authorization, 応答本文があります. 残す情報と除く情報を整理し, 秘密が出ないテストを提案してください.',
  },
  {
    id: 'retry-contract',
    topic: 'testing',
    text: '決済APIの再試行をCodexにレビューさせます. 処理済みか不明なタイムアウトと冪等性キーを含む課題と, 実決済を使わないテストを作ってください.',
  },
  {
    id: 'architecture-walkthrough',
    topic: 'investigation',
    text: 'CodexにHTTP要求が入力から保存へ至る経路を調べさせたい. 根拠となるファイルと関数を示し, 不明箇所は推測しない依頼文を作ってください.',
  },
  {
    id: 'incident-triage',
    topic: 'investigation',
    text: '架空のサービスでエラー率が上昇しました. Codexに変更, 依存先, 負荷を観測だけで切り分けさせる調査指示を作ってください.',
  },
  {
    id: 'ambiguous-requirement',
    topic: 'investigation',
    text: '古い通知を消すという依頼に対し, Codexが実装前に確認すべき保存期間, 対象, 復元の要否を質問にまとめてください.',
  },
  {
    id: 'compare-two-patches',
    topic: 'investigation',
    text: 'Codexが検索時に空白を除く案と保存時に除く案を出しました. 既存データ, 表示名, 一意性への影響と必要な仕様確認を比較してください.',
  },
  {
    id: 'handoff-packet',
    topic: 'investigation',
    text: '逐次テスト成功, 並列は失敗. タイムゾーン差は否定済み, tests/cache.test.tsのみ変更済み. Codexに未確認の一時ファイル名衝突の調査を引き継いでください.',
  },
  {
    id: 'rate-limit-response',
    topic: 'testing',
    text: 'CodexがAPIから429とRetry-After: 3を受け取りました. 読取は最大二回再試行します. 時間を制御したテストと書込時の確認事項を示してください.',
  },
  {
    id: 'service-contract',
    topic: 'testing',
    text: '住所検索アプリのテストをCodexに改善させたい. 成功, 不正な応答, タイムアウトを偽物で検証し, 実APIとの契約も確認する依頼文を作ってください.',
  },
  {
    id: 'rollback-drill',
    topic: 'adoption',
    text: 'Codexを使い, 架空のバージョンと捨てられるDBで切り戻しを練習します. 復旧前後の比較と人の判断が必要な点を含む課題を作ってください.',
  },
  {
    id: 'dependency-risk',
    topic: 'adoption',
    text: '入力検証用の新しいパッケージをCodexに評価させたい. 標準機能, ライセンス, 更新状況, 推移的依存と保守負担を比較する依頼文を作ってください.',
  },
  {
    id: 'mutation-check',
    topic: 'testing',
    text: 'Codexに割引判定の比較演算子を一時的に変えさせ, テストが失敗するか確認したい. 変異を残さない検証課題を作ってください.',
  },
  {
    id: 'export-stream',
    topic: 'investigation',
    text: 'Codexに大量CSV出力のメモリ不足を調査させたい. 全件保持の特定と, 出力順や失敗時の部分ファイルを考慮したストリーミング検証を依頼してください.',
  },
] as const;
