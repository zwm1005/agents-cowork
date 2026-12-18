// 与两段粘连的订单请求同形，只使用占位会话、测试标识及保留域名。
function request(endpoint, sequence, fields) {
  return [
    "curl 'https://example.invalid/demo/orders/" + endpoint + ".xhtml'",
    '-X POST',
    "-H 'Content-Type: application/x-www-form-urlencoded'",
    "-H 'version: 1.0.12'",
    "-H 'mpsessid: example-session-" + sequence + "-not-a-real-credential-0000000000000'",
    "-H 'cmpappkey: sample-app'",
    "-H 'sample-id: sample-app'",
    "-H 'sample-version: 600000000000000000'",
    "-H 'sample-client: sample-client-" + sequence + "'",
    "--data-raw 'appId=demoapp1234&tradeNo=400000000000000001" + fields + "'",
  ].join(' ' + String.fromCharCode(92) + '\n  ')
}
export const sample =
  '帮我查下checkout-demo报错' +
  request('repeatedPayOrder', 1, '&action=commit') +
  request('cancelOrder', 2, '')
export const escaped = sample
  .replaceAll('https:', 'https\\:')
  .replaceAll('\\\n  ', '\\\\\\\n&#x20; ')
  .replaceAll('--data-raw', '\\--data-raw')
