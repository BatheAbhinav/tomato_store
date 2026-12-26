import { Injectable, Logger } from '@nestjs/common';
import type { Actor } from '../auth/auth.decorators.js';
import { AppConfig } from '../platform/config.js';
import { contradicts, templateAnswer } from './answer.js';
import { SupportAgent } from './agent.js';
import { SupportTools, type OrderFacts } from './support.tools.js';

export interface SupportReply {
    answer: string;
    facts: OrderFacts | null;
    source: 'gemini' | 'fallback';
    tools_used: string[];
}

@Injectable()
export class SupportService {
    private readonly logger = new Logger('Support');

    constructor(
        private readonly tools: SupportTools,
        private readonly agent: SupportAgent,
        private readonly config: AppConfig,
    ) {}

    /** One log line per question, with the outcome. The question's text is never logged. */
    async ask(actor: Actor, question: string, orderId?: string): Promise<SupportReply> {
        const started = Date.now();
        const reply = await this.answer(actor, question, orderId);
        this.logger.log(
            `Answered ${actor.role}:${actor.id} order=${reply.facts?.order_id ?? orderId ?? '-'} source=${reply.source} ` +
                `tools=${reply.tools_used.join(',') || '-'} status=${reply.facts?.status ?? '-'} ` +
                `question_chars=${question.length} in ${Date.now() - started} ms`,
        );
        return reply;
    }

    private async answer(actor: Actor, question: string, orderId?: string): Promise<SupportReply> {
        // Throws 403 or 404 for an order the caller may not see, before any model is involved.
        if (orderId) await this.tools.facts(actor, orderId);

        if (this.agent.enabled) {
            try {
                const reply = await this.agent.ask(
                    actor,
                    question,
                    orderId,
                    AbortSignal.timeout(this.config.supportTimeoutMs),
                );
                const about = reply.order_id ?? orderId ?? null;
                // Read after the model finished, so the check runs against the newest status.
                const facts = about ? await this.tools.facts(actor, about) : null;
                const problem = this.findProblem(reply, facts, orderId);
                if (!problem)
                    return {
                        answer: reply.answer,
                        facts,
                        source: 'gemini',
                        tools_used: reply.tools_used,
                    };
                this.logger.warn(`Discarded a Gemini answer: ${problem}`);
            } catch (error) {
                this.logger.warn(
                    `Gemini was unavailable, using the fallback: ${(error as Error).message}`,
                );
            }
        }

        const id = orderId ?? (await this.tools.likelyOrderId(actor));
        const facts = id ? await this.tools.facts(actor, id) : null;
        return {
            answer: templateAnswer(facts),
            facts,
            source: 'fallback',
            tools_used: [id ? 'get_delay_report' : 'list_my_orders'],
        };
    }

    /** The model's words are only passed on when they agree with the order's real state. */
    private findProblem(
        reply: {
            answer: string;
            order_id: string | null;
            claimed_status: string | null;
            tools_used: string[];
        },
        facts: OrderFacts | null,
        askedAbout?: string,
    ): string | null {
        if (!facts)
            return reply.claimed_status ? 'it claimed a status without naming an order' : null;
        if (reply.tools_used.length === 0)
            return 'it answered about an order without calling a tool';
        if (askedAbout && facts.order_id !== askedAbout)
            return 'it answered about a different order';
        if (reply.claimed_status && reply.claimed_status !== facts.status) {
            return `it claimed ${reply.claimed_status} but the order is ${facts.status}`;
        }
        if (contradicts(reply.answer, facts.status))
            return `its wording contradicts ${facts.status}`;
        return null;
    }
}
