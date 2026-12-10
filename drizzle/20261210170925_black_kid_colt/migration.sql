CREATE TYPE "table_state" AS ENUM('free', 'seated', 'ordered', 'bill_requested', 'dirty');--> statement-breakpoint
CREATE TYPE "reservation_status" AS ENUM('pending', 'confirmed', 'seated', 'cancelled', 'no_show');--> statement-breakpoint
CREATE TABLE "sections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sections_workspace_id_name_unique" UNIQUE("workspace_id","name")
);
--> statement-breakpoint
CREATE TABLE "tables" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"section_id" uuid,
	"name" varchar(50) NOT NULL,
	"seat_count" integer NOT NULL,
	"state" "table_state" DEFAULT 'free'::"table_state" NOT NULL,
	"pos_x" integer,
	"pos_y" integer,
	"merged_into_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tables_workspace_id_name_unique" UNIQUE("workspace_id","name")
);
--> statement-breakpoint
CREATE TABLE "table_state_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"table_id" uuid NOT NULL,
	"from_state" "table_state",
	"to_state" "table_state" NOT NULL,
	"reason" text,
	"actor_user_id" text,
	"order_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"guest_name" varchar(100) NOT NULL,
	"guest_phone" varchar(30),
	"party_size" integer NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"status" "reservation_status" DEFAULT 'pending'::"reservation_status" NOT NULL,
	"table_id" uuid,
	"notes" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "sections_workspace_id_position_idx" ON "sections" ("workspace_id","position");--> statement-breakpoint
CREATE INDEX "tables_workspace_id_section_id_idx" ON "tables" ("workspace_id","section_id");--> statement-breakpoint
CREATE INDEX "table_state_history_table_id_created_at_idx" ON "table_state_history" ("table_id","created_at");--> statement-breakpoint
CREATE INDEX "reservations_workspace_id_scheduled_for_idx" ON "reservations" ("workspace_id","scheduled_for");--> statement-breakpoint
CREATE INDEX "reservations_table_id_idx" ON "reservations" ("table_id");--> statement-breakpoint
ALTER TABLE "sections" ADD CONSTRAINT "sections_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tables" ADD CONSTRAINT "tables_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tables" ADD CONSTRAINT "tables_section_id_sections_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tables" ADD CONSTRAINT "tables_merged_into_id_tables_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "tables"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "table_state_history" ADD CONSTRAINT "table_state_history_table_id_tables_id_fkey" FOREIGN KEY ("table_id") REFERENCES "tables"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "table_state_history" ADD CONSTRAINT "table_state_history_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_table_id_tables_id_fkey" FOREIGN KEY ("table_id") REFERENCES "tables"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "reservations" ADD CONSTRAINT "reservations_created_by_user_id_fkey" FOREIGN KEY ("created_by") REFERENCES "user"("id") ON DELETE SET NULL;