import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const activationVersion = 2;
export const activationNotice = '启用后将安装 Vivic 安卓 App，开启无障碍控制，并向本网关配对这台专用平板。在虚拟平板上登录第三方账号可能触发平台风控，导致登录受限，甚至封号。能否与真手机同时在线由第三方平台决定，请自行判断是否启用。';

export class TabletActivation {
  constructor(directory) {
    // An empty, versioned marker commits consent in one exclusive filesystem operation.
    this.file = join(directory, 'vivic-tablet-agent.activation-v' + activationVersion);
    this.confirmed = lstatSync(this.file, { throwIfNoEntry: false })?.isFile() === true;
  }
  confirm() {
    if (this.confirmed) return;
    writeFileSync(this.file, '', { flag: 'wx', mode: 0o600 });
    this.confirmed = true;
  }
}
