import type { Context } from "@deepseek-ai/cordis";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { z } from "zod";

export const ORDER_TOOL = "lookup_order";
export const orderInput = z.strictObject({
  orderId: z
    .string()
    .regex(/^[A-Z][0-9]{4}$/)
    .describe("订单号，例如 A1001。"),
});
export const orderResult = z.discriminatedUnion("found", [
  z.strictObject({
    found: z.literal(true),
    orderId: orderInput.shape.orderId,
    status: z.enum(["已发货", "待发货"]),
    estimatedDelivery: z.iso.date().nullable(),
  }),
  z.strictObject({ found: z.literal(false), orderId: orderInput.shape.orderId }),
]);

const orders = new Map<string, { status: "已发货" | "待发货"; estimatedDelivery: string | null }>([
  ["A1001", { status: "已发货", estimatedDelivery: "2026-12-08" }],
  ["A1002", { status: "待发货", estimatedDelivery: null }],
]);

const lookupOrder: ToolDefinition = {
  name: ORDER_TOOL,
  description: "获取订单的发货状态和预计送达日期。",
  parameters: z.toJSONSchema(orderInput, { target: "draft-7" }),
  output: {
    schema: {
      type: "object",
      properties: {
        found: { type: "boolean" },
        orderId: { type: "string" },
        status: { type: "string" },
        estimatedDelivery: { oneOf: [{ type: "string" }, { type: "null" }] },
      },
      required: ["found", "orderId"],
      additionalProperties: false,
    },
    render(_args, value) {
      return [{ type: "text", text: JSON.stringify(value) }];
    },
  },
  async execute(args) {
    const { orderId } = orderInput.parse(args);
    const order = orders.get(orderId);
    return order === undefined ? { found: false, orderId } : { found: true, orderId, ...order };
  },
};

export const inject = ["tools"];

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(lookupOrder));
}
