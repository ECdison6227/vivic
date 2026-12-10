import { PhoneError } from './errors.js';

export const sharedHistoryMessage = '群聊与主对话共用记录，虚拟平板已停用。请关闭记录共用后再使用';

export function groupSharesHistory(config) {
  return config?.session?.scope === 'global' || config?.session?.groupScope === 'main' ||
    config?.bindings?.some(binding => binding.session?.groupScope === 'main') === true;
}

export function checkSessionPolicy(config) {
  if (groupSharesHistory(config)) throw new PhoneError(sharedHistoryMessage, { code: 'GROUP_SHARED_SESSION' });
}
