CREATE TABLE "modifier_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"min_selects" integer DEFAULT 0 NOT NULL,
	"max_selects" integer,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modifier_groups_workspace_id_name_unique" UNIQUE("workspace_id","name")
);
--> statement-breakpoint
CREATE TABLE "modifiers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"modifier_group_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"price_delta" integer NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modifiers_group_id_name_unique" UNIQUE("modifier_group_id","name")
);
--> statement-breakpoint
CREATE TABLE "item_modifier_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"menu_item_id" uuid NOT NULL,
	"modifier_group_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_modifier_groups_item_group_unique" UNIQUE("menu_item_id","modifier_group_id")
);
--> statement-breakpoint
CREATE TABLE "modifier_group_nesting" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"parent_group_id" uuid NOT NULL,
	"child_group_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modifier_group_nesting_parent_child_unique" UNIQUE("parent_group_id","child_group_id")
);
--> statement-breakpoint
ALTER TABLE "modifier_groups" ADD CONSTRAINT "modifier_groups_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "modifiers" ADD CONSTRAINT "modifiers_modifier_group_id_modifier_groups_id_fkey" FOREIGN KEY ("modifier_group_id") REFERENCES "modifier_groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "item_modifier_groups" ADD CONSTRAINT "item_modifier_groups_menu_item_id_menu_items_id_fkey" FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "item_modifier_groups" ADD CONSTRAINT "item_modifier_groups_modifier_group_id_modifier_groups_id_fkey" FOREIGN KEY ("modifier_group_id") REFERENCES "modifier_groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "modifier_group_nesting" ADD CONSTRAINT "modifier_group_nesting_parent_group_id_modifier_groups_id_fkey" FOREIGN KEY ("parent_group_id") REFERENCES "modifier_groups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "modifier_group_nesting" ADD CONSTRAINT "modifier_group_nesting_child_group_id_modifier_groups_id_fkey" FOREIGN KEY ("child_group_id") REFERENCES "modifier_groups"("id") ON DELETE CASCADE;