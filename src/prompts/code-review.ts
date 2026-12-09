export const codeReviewPrompts = [
  {
    id: 'double-charge',
    text: `同じIDへの同時請求は一度にまとめ, 失敗後は再試行したい.
\`\`\`js
const paid = new Map();
async function checkout(id, charge) {
  if (paid.has(id)) return paid.get(id);
  const result = await charge(id);
  paid.set(id, result);
  return result;
}
\`\`\`
待機に頼らない再現テストと修正を示し, 再起動後の重複も検討してください.`,
  },
  {
    id: 'monday-museum',
    text: `YYYY-MM-DDは現地の暦日です. 月曜休館の判定をレビューしてください.
\`\`\`js
function isOpen(date) {
  return new Date(date).getDay() !== 1;
}
\`\`\`
2026-01-05を東京とロサンゼルスで比較し, タイムゾーンに依存しない修正とテストを示してください.`,
  },
  {
    id: 'ghost-cart',
    text: `プレビューは元のカートを変更しない仕様です.
\`\`\`js
const cart = { items: [{ sku: 'moon-tea', quantity: 2 }] };
function preview(cart) {
  const draft = { ...cart };
  draft.items[0].quantity -= 1;
  return draft;
}
\`\`\`
二回呼んだ結果と参照関係を説明し, 修正と不変性のテストを示してください.`,
  },
  {
    id: 'search-race',
    text: `検索結果は最後に入力したものだけを表示します.
\`\`\`js
async function search(query) {
  const rows = await fetchResults(query);
  render(rows);
}
\`\`\`
応答順を制御するテストと修正を示し, 通信のキャンセルだけで十分か検討してください.`,
  },
  {
    id: 'infinite-bookshelf',
    text: `昇順で重複のない配列からtargetを探し, なければ-1を返します.
\`\`\`js
function find(values, target) {
  let low = 0, high = values.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (values[mid] < target) low = mid;
    else high = mid;
  }
  return values[low] === target ? low : -1;
}
\`\`\`
終了しない最小例と原因を示し, 修正と境界値テストを提案してください.`,
  },
  {
    id: 'sealed-exam',
    text: `封印済みの答案は編集不可. 未封印なら先生は全答案, 生徒は自分の答案だけ編集できます.
\`\`\`js
function canEdit(user, answer) {
  return user.role === 'teacher' ||
    answer.ownerId === user.id && !answer.locked;
}
\`\`\`
条件の食い違いを真理値表で示し, 読みやすく修正してください.`,
  },
  {
    id: 'locked-airlock',
    text: `acquireはロック取得時に解放関数を返します. 解放関数は例外を投げません.
\`\`\`js
async function runWithLock(acquire, work) {
  const release = await acquire();
  const value = await work();
  release();
  return value;
}
\`\`\`
workの成功と失敗, acquireの失敗を検討し, ロックの解放をテストしてください.`,
  },
  {
    id: 'unfinished-archive',
    text: `saveは非同期です. 保存は一件ずつ行い, 失敗してもcloseを呼びます.
\`\`\`js
async function archive(rows, save, close) {
  rows.forEach(async row => {
    await save(row);
  });
  await close();
}
\`\`\`
問題を説明し, 保存失敗を呼び出し元へ返す修正とテストを示してください.`,
  },
  {
    id: 'auction-prices',
    text: `空でない正数配列の最小値を, 元の配列を変えずに返したい.
\`\`\`js
function cheapest(prices) {
  return prices.sort()[0];
}
\`\`\`
[3, 20, 100]で問題を示し, 大きな配列も考慮した修正とテストを提案してください.`,
  },
  {
    id: 'perfect-coverage',
    text: `料金は12歳以下が500円, 13歳以上が1000円です. 年齢は0以上の整数です.
\`\`\`js
function fare(age) {
  return age < 12 ? 500 : 1000;
}
for (const age of [8, 12, 20]) {
  const expected = fare(age);
  assert.equal(fare(age), expected);
}
\`\`\`
実装とテストの問題を修正し, 比較演算子の変異でテストを検証してください.`,
  },
  {
    id: 'null-ban-list',
    text: `SQLiteのusersにはID 1, 2, 3があり, bansのcustomer_idには2とNULLがあります. 停止されていない利用者を返したい.
\`\`\`sql
SELECT id FROM users
WHERE id NOT IN (SELECT customer_id FROM bans);
\`\`\`
結果を三値論理で説明し, 修正と検証例を示してください.`,
  },
  {
    id: 'vanishing-customers',
    text: `注文のない顧客も含め, 支払済み注文だけを結合したい.
\`\`\`sql
SELECT c.id, o.id
FROM customers c LEFT JOIN orders o ON o.customer_id = c.id
WHERE o.status = 'paid';
\`\`\`
注文なし, 未払のみ, 支払済みありの結果を確認し, 修正とテストを示してください.`,
  },
  {
    id: 'empty-order-count',
    text: `注文のない店舗は0件と表示します. orders.idはNULLにならない主キーです.
\`\`\`sql
SELECT s.id, COUNT(*) AS orders
FROM shops s LEFT JOIN orders o ON o.shop_id = s.id
GROUP BY s.id;
\`\`\`
誤って1件になる理由を説明し, 修正と0件, 1件, 2件のテストを示してください.`,
  },
  {
    id: 'midnight-double-count',
    text: `UTCの注文を日別に集計します. 隣り合う日の集計は重複しない仕様です.
\`\`\`sql
SELECT COUNT(*) FROM orders
WHERE created_at BETWEEN :start AND :next_midnight;
\`\`\`
日境界の問題を修正し, 境界直前と境界上をテストしてください.`,
  },
  {
    id: 'unstable-pages',
    text: `在庫を20件ずつ表示します. 同じ価格の商品があり, 閲覧中のデータは変わりません.
\`\`\`sql
SELECT id, price FROM products
ORDER BY price LIMIT 20 OFFSET :offset;
\`\`\`
ページ境界での順序の問題を説明し, idを使って修正してください.`,
  },
  {
    id: 'coin-rounding',
    text: `SQLiteで金額をREAL型に保存し, 合計を比較しています.
\`\`\`sql
SELECT SUM(amount) = 0.3 AS matches FROM sales;
-- amount: 0.1, 0.2
\`\`\`
問題と整数の最小単位を使う設計を説明し, 移行時の確認事項を挙げてください.`,
  },
  {
    id: 'name-as-sql',
    text: `名前で顧客を検索します. dbはSQLと値を別々に渡せます.
\`\`\`js
function findCustomer(db, name) {
  return db.all("SELECT id FROM customers WHERE name = '" + name + "'");
}
\`\`\`
引用符を含む名前とSQLインジェクションの問題を示し, 修正とテストを提案してください.`,
  },
  {
    id: 'last-seat',
    text: `残席1を二人が別トランザクションで同時予約します.
\`\`\`sql
SELECT remaining FROM shows WHERE id = :id;
-- remaining > 0 なら予約を作る
UPDATE shows SET remaining = remaining - 1 WHERE id = :id;
\`\`\`
競合の時系列を示し, 条件付き更新と予約作成を同一トランザクションで行う案を検討してください.`,
  },
  {
    id: 'unique-migration',
    text: `PostgreSQLでメールアドレスに一意制約を追加します. 重複行には別々の注文履歴があります.
\`\`\`sql
ALTER TABLE users ADD CONSTRAINT users_email_unique UNIQUE (email);
\`\`\`
重複を勝手に削除せずに移行する計画と, NULLや大文字小文字の確認事項を示してください.`,
  },
  {
    id: 'shared-notebook',
    text: `呼び出しごとに独立したメモが必要です.
\`\`\`python
def card(name, notes=[]):
    notes.append(name)
    return notes
\`\`\`
引数省略時に二回呼んだ結果を説明し, 修正とテストを示してください.`,
  },
  {
    id: 'same-label',
    text: `文字列の値がreadyなら処理を開始します.
\`\`\`python
def can_start(status):
    return status is 'ready'
\`\`\`
同一性と値の比較の違いを説明し, 動的に作った文字列でも動く修正とテストを示してください.`,
  },
  {
    id: 'consumed-stream',
    text: `一度しか走査できない入力から, 正の値の件数と合計を返します.
\`\`\`python
def report(values):
    count = sum(1 for value in values if value > 0)
    total = sum(value for value in values if value > 0)
    return count, total
\`\`\`
iter([1, 2, -1])の結果を説明し, 全件コピーせず一回で走査する修正とテストを示してください.`,
  },
  {
    id: 'late-buttons',
    text: `各関数は作成時の番号を返す仕様です.
\`\`\`python
actions = []
for number in range(3):
    actions.append(lambda: number)
\`\`\`
後から呼んだ結果と原因を説明し, 修正とテストを示してください.`,
  },
  {
    id: 'cropped-sensors',
    text: `時刻と温度の件数が違う場合はエラーにします. Python 3.11を使います.
\`\`\`python
def readings(times, temperatures):
    return list(zip(times, temperatures))
\`\`\`
問題を説明し, zipのstrictオプションを使った修正をイテレータでもテストしてください.`,
  },
  {
    id: 'shared-grid',
    text: `独立した三行の盤面を作りたい.
\`\`\`python
grid = [[0] * 3] * 3
grid[0][1] = 7
\`\`\`
実際の盤面と参照関係を示し, 修正とテストを提案してください.`,
  },
  {
    id: 'dictionary-cleanup',
    text: `値が0の項目を呼び出し元の辞書から削除します.
\`\`\`python
def remove_zero(counts):
    for key, value in counts.items():
        if value == 0:
            del counts[key]
\`\`\`
問題を説明し, 複数の0がある場合も動く修正とテストを示してください.`,
  },
  {
    id: 'hidden-file-error',
    text: `設定ファイルがない場合だけ空の設定を返し, 権限エラーや不正なJSONは通知します.
\`\`\`python
try:
    with open(path, encoding='utf-8') as file:
        return json.load(file)
except Exception:
    return {}
\`\`\`
例外処理を修正し, 三つの場合をテストしてください.`,
  },
  {
    id: 'blocking-coroutine',
    text: `asyncioで通知を並行して待ちます.
\`\`\`python
async def notify(send):
    time.sleep(2)
    await send()
\`\`\`
問題を説明し, 実際の待ち時間に頼らないテストと修正を示してください.`,
  },
  {
    id: 'temporary-export',
    text: `exportが失敗しても一時ファイルを残さない仕様です.
\`\`\`python
path = make_temporary_file()
export(path)
os.unlink(path)
\`\`\`
後始末を修正し, exportと削除の両方が失敗した場合も検討してください.`,
  },
  {
    id: 'archive-boundary',
    text: `信頼できないZIPを作業ディレクトリに展開します.
\`\`\`python
for entry in archive.infolist():
    target = os.path.join(destination, entry.filename)
    with open(target, 'wb') as output:
        output.write(archive.read(entry))
\`\`\`
パスの境界を守る方法を示し, シンボリックリンクとWindowsのパスも検討してください.`,
  },
  {
    id: 'zero-volume',
    text: `音量0は有効で, nullまたは未指定の場合だけ50を使います.
\`\`\`js
function volume(settings) {
  return settings.volume || 50;
}
\`\`\`
問題を修正し, 0, 50, null, 未指定をテストしてください.`,
  },
  {
    id: 'unsafe-greeting',
    text: `信頼できない表示名を文字として表示します.
\`\`\`js
function greet(element, name) {
  element.innerHTML = 'Hello, ' + name;
}
\`\`\`
HTMLとして解釈される問題を示し, 修正とテストを提案してください.`,
  },
  {
    id: 'identity-map',
    text: `同じ座標の値から同じ倉庫を取得したい. xとyは整数です.
\`\`\`js
const stores = new Map();
stores.set({ x: 1, y: 2 }, 'north');
console.log(stores.get({ x: 1, y: 2 }));
\`\`\`
結果とキー比較を説明し, 衝突しないキーとテストを提案してください.`,
  },
  {
    id: 'truthful-fetch',
    text: `HTTP 500は失敗として呼び出し元に知らせます.
\`\`\`js
async function load(url) {
  const response = await fetch(url);
  return response.json();
}
\`\`\`
通信失敗とHTTPエラーの違いを説明し, 修正と不正なJSONを含むテストを示してください.`,
  },
  {
    id: 'post-retry',
    text: `サーバーが依頼を受け取った後に応答だけ失われる場合があります.
\`\`\`js
try {
  return await createDelivery(order);
} catch {
  return await createDelivery(order);
}
\`\`\`
二重配達の原因を説明し, 冪等性キーを使える場合と使えない場合の対処を比較してください.`,
  },
  {
    id: 'missing-validation',
    text: `外部JSONのcountは0以上の整数である必要があります.
\`\`\`ts
type Settings = { count: number };
function load(raw: string): Settings {
  return JSON.parse(raw) as Settings;
}
\`\`\`
型アサーションの限界を説明し, 不正な入力を拒否する検証とテストを示してください.`,
  },
  {
    id: 'unstable-comparator',
    text: `数値の優先度の降順に並べ, 同じ優先度は元の順を維持します.
\`\`\`js
jobs.sort((a, b) => a.priority > b.priority ? -1 : 1);
\`\`\`
比較関数を修正し, 同値のテストと元配列の変更に関する確認事項を示してください.`,
  },
  {
    id: 'defer-in-loop',
    text: `ファイルを一つずつ処理し, 同時に開くのは最大一つにします.
\`\`\`go
for _, name := range names {
    f, err := os.Open(name)
    if err != nil { return err }
    defer f.Close()
    if err := process(f); err != nil { return err }
}
\`\`\`
deferの問題を修正し, 処理とcloseの失敗をどう扱うか示してください.`,
  },
  {
    id: 'nil-map',
    text: `単語の出現数を数えます.
\`\`\`go
func count(words []string) map[string]int {
    var counts map[string]int
    for _, word := range words { counts[word]++ }
    return counts
}
\`\`\`
空入力と非空入力の動作を説明し, 修正とテストを示してください.`,
  },
  {
    id: 'concurrent-counter',
    text: `二つのgoroutineが100回ずつ加算し, 最終値を200にしたい.
\`\`\`go
var count int
for i := 0; i < 2; i++ {
    go func() { for j := 0; j < 100; j++ { count++ }; done <- true }()
}
<-done; <-done
fmt.Println(count)
\`\`\`
競合を説明し, 修正とrace detectorによる検証を示してください.`,
  },
  {
    id: 'cancelled-worker',
    text: `workerはcontextが終了したら待機中でも抜けます.
\`\`\`go
func worker(ctx context.Context, jobs <-chan Job) error {
    for {
        job := <-jobs
        handle(job)
    }
}
\`\`\`
仕事が来ない場合とchannelが閉じた場合を検討し, 修正とテストを示してください.`,
  },
  {
    id: 'response-body',
    text: `HTTP応答のbodyは成功時も失敗時も閉じる必要があります.
\`\`\`go
resp, err := client.Do(req)
if err != nil { return err }
if resp.StatusCode != 200 { return fmt.Errorf("bad status") }
return json.NewDecoder(resp.Body).Decode(&result)
\`\`\`
修正し, HTTPエラーとJSONエラーでも閉じることをテストしてください.`,
  },
  {
    id: 'utf8-cut',
    text: `任意のUTF-8文字列から最初の文字を取得します.
\`\`\`rust
fn first(s: &str) -> &str {
    &s[0..1]
}
\`\`\`
空文字と日本語での問題を説明し, Unicodeスカラー値を返すOption<char>で修正してください.`,
  },
  {
    id: 'decimal-scale',
    text: `BigDecimalの数値を比較します. 小数点以下の桁数は比較条件ではありません.
\`\`\`java
new BigDecimal("1.0").equals(new BigDecimal("1.00"))
\`\`\`
結果を説明し, 修正とテストを示してください. nullの扱いは未定です.`,
  },
  {
    id: 'file-name-spaces',
    text: `ディレクトリ内の通常ファイルを処理します. 名前には空白や改行も含まれます.
\`\`\`bash
for file in $(find "$dir" -type f); do
  process "$file"
done
\`\`\`
問題を説明し, NUL区切りを使う修正とテストを示してください.`,
  },
  {
    id: 'pipeline-status',
    text: `backupが失敗したらスクリプト全体を失敗にします.
\`\`\`bash
backup | gzip > backup.gz
echo "backup complete"
\`\`\`
パイプラインの問題を修正し, 部分出力の扱いも検討してください.`,
  },
  {
    id: 'keyboard-button',
    text: `削除操作はキーボードでも使える必要があります.
\`\`\`html
<div class="delete" onclick="removeItem()">Delete</div>
\`\`\`
buttonへの修正と, フォーム送信やアクセシビリティのテストを示してください.`,
  },
  {
    id: 'private-cache',
    text: `利用者ごとに異なる請求明細を共有キャッシュ経由で返します.
\`\`\`http
HTTP/1.1 200 OK
Cache-Control: public, max-age=3600
Content-Type: application/json
\`\`\`
情報漏えいの危険を説明し, 保存させないヘッダーと検証方法を示してください.`,
  },
  {
    id: 'csv-formula',
    text: `外部入力の顧客名をCSVに出力し, 表計算ソフトで開きます.
\`\`\`js
stringify([{ name: '=1+1' }], { header: true });
\`\`\`
数式として解釈される危険を説明し, 対象ソフトに応じた対策とテストを提案してください.`,
  },
  {
    id: 'yaml-public-binding',
    text: `認証のないローカル開発用の管理画面です.
\`\`\`yaml
admin:
  host: 0.0.0.0
  port: 9000
\`\`\`
公開の危険をレビューし, ローカルに限定する設定と待受の検証方法を示してください.`,
  },
] as const;
