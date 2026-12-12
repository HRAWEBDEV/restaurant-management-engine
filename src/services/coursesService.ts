import { z } from "@hono/zod-openapi";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { DBExecutor } from "../db/connect";
import { orders, selectOrderSchema } from "../db/schemas/orders";
import { courses, selectCourseSchema } from "../db/schemas/courses";
import { orderLineItems } from "../db/schemas/orderLineItems";
import { workspaces } from "../db/schemas/workspaces";
import { ConflictError } from "../utils/ConflictError";
import { isUniqueViolation } from "../utils/dbErrors";
import { InternalError } from "../utils/InternalError";
import { dispatchDomainEvent } from "../events/bus";
import { recalculateOrderTotals } from "./orders/recalculateOrderTotals";
import { EventLogger } from "./eventLoggerService";

const createCourseSchema = z.object({
  version: z.number().int().min(1),
  name: z.string().min(1).max(100),
});

type CreateCourseInput = z.infer<typeof createCourseSchema>;

type CreateCourseProps = CreateCourseInput & {
  orderId: string;
  workspaceId: string;
  userId: string;
};

const createCourseResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  course: selectCourseSchema.nullable(),
});

type CreateCourseResponse = z.infer<typeof createCourseResponseSchema>;

type FireCourseProps = {
  orderId: string;
  courseId: string;
  workspaceId: string;
  userId: string;
  version: number;
};

const fireCourseResponseSchema = z.object({
  order: selectOrderSchema.nullable(),
  course: selectCourseSchema.nullable(),
});

type FireCourseResponse = z.infer<typeof fireCourseResponseSchema>;

/**
 * Coursing (docs/plan/04-orders.md): a course is a firing round within an
 * order. Firing stamps `fired_at` on the course and on its lines, sweeps
 * the order's courseless ("fire with the next course") placed lines into
 * the same fire, flips the order from `open` to `in_progress` on the first
 * fire, and emits `order.course.fired` — the event Phase 5 turns into
 * kitchen tickets and the depletion subscriber turns into stock
 * movements. Course creation is quiet (no event/audit); the fire is the
 * operational moment.
 */
class CoursesService {
  constructor(private readonly db: DBExecutor) {}

  /**
   * Creates an unfired course on a non-terminal order; position is the
   * per-order sequence (max + 1, unique, retried on the constraint).
   *
   * Returns null when the order does not exist in this workspace.
   */
  async createCourse(props: CreateCourseProps): Promise<CreateCourseResponse> {
    const [existing] = await this.db
      .select()
      .from(orders)
      .where(
        and(eq(orders.id, props.orderId), eq(orders.workspaceId, props.workspaceId)),
      )
      .limit(1);

    if (!existing) {
      return { order: null, course: null };
    }

    if (
      existing.status === "completed" ||
      existing.status === "cancelled"
    ) {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot take new courses`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const { order, course } = await this.db.transaction(async (tx) => {
          const [course] = await tx
            .insert(courses)
            .values({
              orderId: props.orderId,
              name: props.name,
              position: sql`(select coalesce(max(${courses.position}), 0) + 1 from ${courses} where ${courses.orderId} = ${props.orderId})`,
              firedAt: null,
            })
            .returning();

          if (!course) {
            throw new InternalError("course insert returned no row");
          }

          const { order } = await recalculateOrderTotals(
            tx,
            props.orderId,
            existing.version + 1,
          );

          return { order, course };
        });

        return { order, course };
      } catch (error) {
        if (isUniqueViolation(error) && attempt < 4) {
          continue;
        }

        throw error;
      }
    }

    throw new InternalError("could not allocate a course position");
  }

  /**
   * Fires a course: stamps `fired_at`, moves its placed lines (and the
   * order's courseless placed lines — fire-with-next) to `fired`, flips an
   * `open` order to `in_progress`, and emits `order.course.fired`. Firing
   * requires a placed (open) order; a draft must be placed first. A course
   * with nothing to fire (no assigned lines and no courseless lines) is a
   * conflict.
   *
   * Returns null when the order or course does not exist in this workspace.
   */
  async fireCourse(props: FireCourseProps): Promise<FireCourseResponse> {
    const [existing] = await this.db
      .select()
      .from(orders)
      .where(
        and(eq(orders.id, props.orderId), eq(orders.workspaceId, props.workspaceId)),
      )
      .limit(1);

    if (!existing) {
      return { order: null, course: null };
    }

    if (existing.status !== "open" && existing.status !== "in_progress") {
      throw new ConflictError(
        `an order in status "${existing.status}" cannot fire a course; place it first`,
      );
    }

    if (existing.version !== props.version) {
      throw new ConflictError(
        `order version mismatch: expected ${props.version}, current ${existing.version}`,
      );
    }

    const organizationId = await this.getWorkspaceOrganizationId(
      props.workspaceId,
    );

    if (!organizationId) {
      return { order: null, course: null };
    }

    const [course] = await this.db
      .select()
      .from(courses)
      .where(
        and(eq(courses.id, props.courseId), eq(courses.orderId, existing.id)),
      )
      .limit(1);

    if (!course) {
      return { order: null, course: null };
    }

    if (course.firedAt !== null) {
      throw new ConflictError(`course "${course.name}" already fired`);
    }

    const firedAt = new Date();

    const { order, firedCourse, event } = await this.db.transaction(
      async (tx) => {
        const lines = await tx
          .select()
          .from(orderLineItems)
          .where(
            and(
              eq(orderLineItems.orderId, existing.id),
              eq(orderLineItems.status, "placed"),
            ),
          )
          .orderBy(asc(orderLineItems.createdAt));

        // The course's own lines plus the courseless ones (fire-with-next).
        const toFire = lines.filter(
          (line) => line.courseId === course.id || line.courseId === null,
        );

        if (toFire.length === 0) {
          throw new ConflictError("there is nothing to fire on this course");
        }

        const firedIds = toFire.map((line) => line.id);

        await tx
          .update(orderLineItems)
          .set({ status: "fired" })
          .where(
            and(
              eq(orderLineItems.orderId, existing.id),
              inArray(orderLineItems.id, firedIds),
            ),
          );

        const [firedCourse] = await tx
          .update(courses)
          .set({ firedAt })
          .where(eq(courses.id, course.id))
          .returning();

        if (!firedCourse) {
          throw new InternalError("course fire returned no row");
        }

        const { order } = await recalculateOrderTotals(
          tx,
          existing.id,
          existing.version + 1,
        );

        const [reloaded] = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, existing.id))
          .limit(1);

        if (!reloaded) {
          throw new InternalError("course fire lost the order row");
        }

        // The first fire drives the order deeper into the lifecycle.
        let current = reloaded;
        if (current.status === "open") {
          const [inProgress] = await tx
            .update(orders)
            .set({ status: "in_progress" })
            .where(eq(orders.id, existing.id))
            .returning();

          if (!inProgress) {
            throw new InternalError("course fire returned no order");
          }

          current = inProgress;
        }

        const event = await new EventLogger(tx).record({
          organizationId,
          workspaceId: props.workspaceId,
          type: "order.course.fired",
          payload: { orderId: existing.id, courseId: course.id },
          actorUserId: props.userId,
        });

        return { order: current, firedCourse, event };
      },
    );

    dispatchDomainEvent(event);

    return { order, course: firedCourse };
  }

  private async getWorkspaceOrganizationId(workspaceId: string) {
    const [workspace] = await this.db
      .select({ organizationId: workspaces.organizationId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    return workspace?.organizationId ?? null;
  }
}

export type {
  CreateCourseInput,
  CreateCourseProps,
  CreateCourseResponse,
  FireCourseProps,
  FireCourseResponse,
};
export {
  createCourseSchema,
  createCourseResponseSchema,
  fireCourseResponseSchema,
  CoursesService,
};
