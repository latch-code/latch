import { buildNativeTlsHelper } from '@latch-code/host/build-native-tls'

export default async function setup(): Promise<void> {
  await buildNativeTlsHelper()
}
