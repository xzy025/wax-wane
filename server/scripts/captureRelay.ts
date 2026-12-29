import 'dotenv/config'
import { captureFromArchive } from '../services/relayDaily'
const root = process.env.RELAY_HISTORY_ROOT?.trim()
if (!root) throw Error('请配置 RELAY_HISTORY_ROOT')
const result = await captureFromArchive(root, Date.now(), true)
console.log(result)
if (result.failures.length) process.exitCode = 1
