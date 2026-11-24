export class SpaceError extends Error {
    constructor(status, message, card) {
        super(message);
        this.status = status;
        this.card = card;
    }
}

export class ChecklistMatchError extends SpaceError {
    constructor(reason) { super(400, '无法唯一匹配清单或条目：' + reason); }
}
