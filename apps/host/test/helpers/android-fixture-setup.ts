import { buildAndroidFixture, resolveAndroidJavaHome } from '@latch-code/testkit'

/** Compiled before Android Host interop tests start when a JDK 21+ toolchain is installed. */
export default async function setup(): Promise<void> {
  if (resolveAndroidJavaHome()) await buildAndroidFixture()
}
