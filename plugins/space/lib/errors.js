export class SpaceError extends Error {
    constructor(status, message, card) {
        super(message);
        this.status = status;
        this.card = card;
    }
}
