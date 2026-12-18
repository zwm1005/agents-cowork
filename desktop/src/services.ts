// 只填写公开地址。中继账号和密钥由每台设备单独配置。
// 任务中心留空表示未部署，手机网关使用保留的 .invalid 占位域名。
export const sourceUrl = 'https://github.com/zwm1005/agents-cowork'
export const services = {
  broker: 'wss://localhost:8084/mqtt',
  stun: 'stun:127.0.0.1:3478',
  turn: 'turn:127.0.0.1:3478',
  tasks: '',
  mobile: 'https://mobile.invalid/cowork/',
}
