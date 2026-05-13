/**
 * Safe tool definitions for the Culturally Aware Autonomous Action Agent.
 * Callers resolve tool execution (navigate, follow) on the client or via guarded API routes.
 */

export const getSafeTools = (user) => {
  if (!user?.agentActionsEnabled) return []; // THE CONSENT GATE
  return [
    {
      name: "navigate_to_screen",
      description: "Navigates the user's app to a specific screen.",
      parameters: {
        type: "object",
        properties: { screenName: { type: "string" } },
        required: ["screenName"],
      },
    },
    {
      name: "follow_user",
      description: "Follows a specific user on the platform.",
      parameters: {
        type: "object",
        properties: { targetUsername: { type: "string" } },
        required: ["targetUsername"],
      },
    },
  ];
};
