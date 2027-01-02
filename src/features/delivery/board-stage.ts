export function deliveryBoardStage(order: { fulfillment_status: string; production_status: string }) {
  switch (order.fulfillment_status) {
    case "pending":
      return ["ready", "not_required"].includes(order.production_status) ? "waiting" : "preparing";
    case "awaiting_assignment": return "waiting";
    case "assigned": return "assigned";
    case "picked_up": return "picked_up";
    default: return "route";
  }
}
