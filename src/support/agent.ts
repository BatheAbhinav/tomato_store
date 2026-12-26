import type { Actor } from '../auth/auth.decorators.js';
import type { OrderStatus } from '../platform/schema.js';

export interface AgentReply {
    answer: string;
    order_id: string | null;
    claimed_status: OrderStatus | null;
    tools_used: string[];
}

/** Anything that can answer from tools. Tests swap in a fake. */
export abstract class SupportAgent {
    abstract readonly enabled: boolean;
    abstract ask(
        actor: Actor,
        question: string,
        orderId: string | undefined,
        signal: AbortSignal,
    ): Promise<AgentReply>;
}
