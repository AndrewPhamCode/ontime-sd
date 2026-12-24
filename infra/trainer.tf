# The weekly training host. See ADR-0060 (supersedes the laptop part of ADR-0049).
#
# ADR-0049 keeps training off the collection host, because a training run starved
# a t4g.small until it could not schedule SSH, HTTP or the SSM agent, and the
# collector lost ten minutes of data that cannot be backfilled. This is the same
# rule with the laptop taken out: a SECOND, short-lived EC2 instance does the
# training, so nothing depends on a personal machine being awake and the
# collector never shares a box with the job.
#
# Shape of one run:
#
#   EventBridge Scheduler (Tuesday 05:00 Pacific)
#     -> launches an instance from the launch template below
#     -> it asks the collector, over SSM Run Command, to export two weeks of
#        derived tables to S3 (the collector does a light read-only dump and is
#        never reconfigured, exposed or replaced)
#     -> it restores them into a throwaway Postgres, runs `make weekly`
#     -> it uploads the scored rows to S3 and asks the collector to load them,
#        after the same arrival-match check ship-model.sh does
#     -> it terminates itself (shutdown behaviour is "terminate")
#
# Tuesday, not Monday: a week is only complete two days after its Sunday
# (SETTLE_DAYS in ontime_sd/weekly.py).
#
# Nothing here touches aws_instance.collector or its user_data. Changing either
# would REPLACE the collector (user_data_replace_on_change), so every change for
# this feature is additive and lives in this file plus a policy statement in iam.tf.

variable "trainer_instance_type" {
  description = <<-EOT
    Graviton instance for training. r7g.large has 16 GB, which holds two weeks of
    arrivals and the LightGBM training matrix with room to spare. It only exists
    for the length of a run, so the price is cents per week.
  EOT
  type        = string
  default     = "r7g.large"
}

variable "trainer_schedule" {
  description = "Cron for the weekly run, evaluated in trainer_schedule_timezone."
  type        = string
  default     = "cron(0 5 ? * TUE *)"
}

variable "trainer_schedule_timezone" {
  type    = string
  default = "America/Los_Angeles"
}

variable "trainer_enabled" {
  description = <<-EOT
    The schedule is created DISABLED by default. Run the first one by hand
    (see RUNBOOK) and watch it before letting the clock start it.
  EOT
  type        = bool
  default     = false
}

# ------------------------------------------------------------------ handoff data

resource "aws_s3_bucket" "handoff" {
  bucket_prefix = "ontime-sd-handoff-"
}

resource "aws_s3_bucket_public_access_block" "handoff" {
  bucket                  = aws_s3_bucket.handoff.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "handoff" {
  bucket = aws_s3_bucket.handoff.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# The exports are scratch. They are rebuilt from the collector every run, so keep
# them a week for debugging a failed run and no longer.
resource "aws_s3_bucket_lifecycle_configuration" "handoff" {
  bucket = aws_s3_bucket.handoff.id

  rule {
    id     = "expire-scratch"
    status = "Enabled"
    filter {}

    expiration {
      days = 7
    }
  }
}

# ------------------------------------------------------------------ trainer IAM

resource "aws_iam_role" "trainer" {
  name = "ontime-sd-trainer"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ec2.amazonaws.com" }
    }]
  })
}

# The collector as it runs, found by its Name tag. Fails the plan if there is not
# exactly one running, which is the right outcome: there is nothing to grant.
data "aws_instance" "collector_running" {
  filter {
    name   = "tag:Name"
    values = ["ontime-sd-collector"]
  }
  filter {
    name   = "instance-state-name"
    values = ["running"]
  }
}

data "aws_iam_policy_document" "trainer" {
  statement {
    sid       = "HandoffObjects"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.handoff.arn}/*"]
  }

  statement {
    sid       = "HandoffList"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.handoff.arn]
  }

  # Write saved models, and nothing else in that bucket: no delete, no list.
  # Versioning keeps anything overwritten. ADR-0067.
  statement {
    sid       = "SaveModels"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.models.arn}/models/*"]
  }

  # Run a shell command on the collector, and only the collector. The document is
  # AWS's own AWS-RunShellScript; the instance is named, not wildcarded.
  #
  # The instance comes from data.aws_instance.collector_running, not from
  # aws_instance.collector. The running collector's user_data predates the 15 s
  # poll change (ADR-0052), so Terraform plans to replace it, and anything that
  # depends on the resource is dragged into that replacement, even under
  # -target. Looking the instance up keeps role changes away from it. ADR-0066.
  statement {
    sid     = "RunCommandOnTheCollector"
    effect  = "Allow"
    actions = ["ssm:SendCommand"]
    resources = [
      data.aws_instance.collector_running.arn,
      "arn:aws:ssm:${var.region}::document/AWS-RunShellScript",
    ]
  }

  statement {
    sid       = "ReadCommandResults"
    effect    = "Allow"
    actions   = ["ssm:GetCommandInvocation", "ssm:ListCommandInvocations"]
    resources = ["*"]
  }

  statement {
    sid       = "ReportOutcome"
    effect    = "Allow"
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["OnTimeSD"]
    }
  }
}

resource "aws_iam_role_policy" "trainer" {
  name   = "ontime-sd-trainer"
  role   = aws_iam_role.trainer.id
  policy = data.aws_iam_policy_document.trainer.json
}

# So the trainer can be reached with Session Manager if a run needs debugging,
# with no SSH port open.
resource "aws_iam_role_policy_attachment" "trainer_ssm_core" {
  role       = aws_iam_role.trainer.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "trainer" {
  name = "ontime-sd-trainer"
  role = aws_iam_role.trainer.name
}

# The collector needs to read and write the handoff prefix, because the export and
# the load both run ON it through SSM. This is an in-place IAM change, not an
# instance change.
data "aws_iam_policy_document" "collector_handoff" {
  statement {
    sid       = "HandoffObjects"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.handoff.arn}/*"]
  }
}

resource "aws_iam_role_policy" "collector_handoff" {
  name   = "ontime-sd-collector-handoff"
  role   = aws_iam_role.collector.id
  policy = data.aws_iam_policy_document.collector_handoff.json
}

# --------------------------------------------------------------- trainer network

# No inbound rules at all. The trainer is reached only through SSM, and it talks
# to the collector only through SSM and S3, so it never needs Postgres exposed.
resource "aws_security_group" "trainer" {
  name        = "ontime-sd-trainer"
  description = "Training host: no inbound, everything outbound"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "ontime-sd-trainer" }
}

resource "aws_vpc_security_group_egress_rule" "trainer_all" {
  security_group_id = aws_security_group.trainer.id
  description       = "Package mirrors, GitHub, S3, SSM, CloudWatch"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# ----------------------------------------------------------------- launch template

resource "aws_launch_template" "trainer" {
  name          = "ontime-sd-trainer"
  image_id      = data.aws_ssm_parameter.al2023.value
  instance_type = var.trainer_instance_type

  iam_instance_profile {
    name = aws_iam_instance_profile.trainer.name
  }

  # The instance ends itself with `shutdown -h now`. With this set that means
  # terminate, not stop, so a finished or crashed run never leaves a billed box.
  instance_initiated_shutdown_behavior = "terminate"

  network_interfaces {
    associate_public_ip_address = true
    subnet_id                   = aws_subnet.public.id
    security_groups             = [aws_security_group.trainer.id]
    delete_on_termination       = true
  }

  block_device_mappings {
    device_name = "/dev/xvda"

    ebs {
      volume_size           = 60
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  # IMDSv2 only, so a request-forgery bug in anything running here cannot read
  # the role's credentials with a plain GET.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  user_data = base64encode(templatefile("${path.module}/trainer_user_data.sh", {
    region      = var.region
    repo_url    = var.repo_url
    repo_ref    = var.repo_ref
    bucket      = aws_s3_bucket.handoff.id
    collector   = aws_instance.collector.id
    max_runtime = "4h"
  }))

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "ontime-sd-trainer" }
  }
}

# ---------------------------------------------------------------------- schedule

data "aws_iam_policy_document" "scheduler_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "scheduler" {
  name               = "ontime-sd-trainer-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume.json
}

data "aws_iam_policy_document" "scheduler" {
  statement {
    sid       = "LaunchFromTheTemplate"
    effect    = "Allow"
    actions   = ["ec2:RunInstances", "ec2:CreateTags"]
    resources = ["*"]
  }

  # Without this the launch fails with an authorization error that does not name
  # the role, which is slow to diagnose. Scoped to the one role.
  statement {
    sid       = "PassTheTrainerRole"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.trainer.arn]
  }
}

resource "aws_iam_role_policy" "scheduler" {
  name   = "ontime-sd-trainer-scheduler"
  role   = aws_iam_role.scheduler.id
  policy = data.aws_iam_policy_document.scheduler.json
}

resource "aws_scheduler_schedule" "trainer" {
  name  = "ontime-sd-weekly-train"
  state = var.trainer_enabled ? "ENABLED" : "DISABLED"

  schedule_expression          = var.trainer_schedule
  schedule_expression_timezone = var.trainer_schedule_timezone

  flexible_time_window {
    mode = "OFF"
  }

  target {
    # The "universal target": calls the EC2 RunInstances API directly, so no
    # Lambda is needed just to start a server.
    arn      = "arn:aws:scheduler:::aws-sdk:ec2:runInstances"
    role_arn = aws_iam_role.scheduler.arn

    input = jsonencode({
      MinCount = 1
      MaxCount = 1
      LaunchTemplate = {
        LaunchTemplateId = aws_launch_template.trainer.id
        Version          = "$Latest"
      }
    })

    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 3600
    }
  }
}

# ------------------------------------------------------------------------ alarm

# The job publishes WeeklyTrainFailed=1 from an EXIT trap when anything goes
# wrong, including the max-runtime timeout. A run that never starts at all (the
# schedule disabled, the launch rejected) publishes nothing and is NOT caught by
# this alarm; the README headline going stale is the backstop for that.
resource "aws_cloudwatch_metric_alarm" "trainer_failed" {
  alarm_name        = "ontime-sd-weekly-train-failed"
  alarm_description = "The weekly training run failed. Nothing partial is shipped, so the site keeps showing the last good week."

  namespace   = "OnTimeSD"
  metric_name = "WeeklyTrainFailed"
  statistic   = "Sum"
  period      = 3600

  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.alerts.arn]
}

output "trainer_launch_template" {
  description = "Launch template for the weekly training host. Run one by hand with: aws ec2 run-instances --launch-template LaunchTemplateId=<this>,Version='$Latest' --min-count 1 --max-count 1"
  value       = aws_launch_template.trainer.id
}

output "handoff_bucket" {
  description = "Scratch bucket the collector and trainer exchange exports through."
  value       = aws_s3_bucket.handoff.id
}
