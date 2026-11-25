export class SpaceError extends Error {
    constructor(status, message, card) {
        super(message);
        this.status = status;
        this.card = card;
    }
}

export class MissingSourceAgentError extends SpaceError {
    constructor() { super(400, '文件来源绑定的助手不存在，请重新设置文件来源'); }
}

export class TodoIdentityError extends SpaceError {
    constructor() { super(400, '无法确认来源待办与已有条目的对应关系，已保留原详情'); }
}
