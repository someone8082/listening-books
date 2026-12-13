/**
 * 构建版本元数据（由 Vite 编译期注入，供设置页与诊断日志头核对已安装 APK 版本）。
 */

export interface AppBuildInfo {
  version: string;
  build: string;
  commit: string;
}

export function getAppBuildInfo(): AppBuildInfo {
  const version =
    typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : '0.1.0';
  const build =
    typeof __APP_BUILD__ === 'string' && __APP_BUILD__.trim() ? __APP_BUILD__.trim() : 'dev';
  const commit =
    typeof __APP_COMMIT__ === 'string' && __APP_COMMIT__.trim() ? __APP_COMMIT__.trim() : 'local';
  return { version, build, commit };
}

export function formatAppBuildLabel(info: AppBuildInfo = getAppBuildInfo()): string {
  return `${info.version} (build ${info.build} · ${info.commit})`;
}
