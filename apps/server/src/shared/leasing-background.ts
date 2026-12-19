import { Cron, Interval } from "@nestjs/schedule";

// Supplied by the container before Nest loads decorators. Keep family schedules
// independent, and keep the existing default for non-local deployments.
export const leasingBackgroundEnabled = process.env.LEASING_BACKGROUND_JOBS !== "false";

const skip: MethodDecorator = () => undefined;

export function LeasingCron(expression: string): MethodDecorator {
  return leasingBackgroundEnabled ? Cron(expression) : skip;
}

export function LeasingInterval(ms: number): MethodDecorator {
  return leasingBackgroundEnabled ? Interval(ms) : skip;
}
