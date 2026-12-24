# The weekly trainer on a GitHub runner (.github/workflows/weekly-train.yml).
# ADR-0066.
#
# Everything here is additive. It reuses the trainer's existing policy document
# (infra/trainer.tf), so the runner can do exactly what the EC2 trainer can and
# nothing more: read and write the handoff bucket, send a command to the
# collector and only the collector, and report a metric. It cannot deploy, and
# the deploy role cannot train.
#
# Nothing in this file touches aws_instance.collector or its user_data.

# Which runs may assume this role. The token's sub claim is pinned to the GitHub
# environment "weekly-train", not to a branch:
#
#   repo:AndrewPhamCode@151807689/ontime-sd@1393841749:environment:weekly-train
#
# A job that names an environment gets that sub instead of ":ref:refs/heads/main",
# so this keeps the two roles apart in both directions. The deploy workflow, with
# no environment, cannot assume this role, and this workflow cannot assume the
# deploy role. The environment's own branch rule (main only) is set in GitHub,
# and is what stops a run from another branch reaching it.
data "aws_iam_policy_document" "github_trainer_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    # Immutable subject claims, as for the deploy role (ADR-0048).
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["${var.github_sub_prefix}:environment:weekly-train"]
    }
  }
}

resource "aws_iam_role" "github_trainer" {
  name                 = "ontime-sd-github-trainer"
  assume_role_policy   = data.aws_iam_policy_document.github_trainer_assume.json
  max_session_duration = 14400 # 4h, the workflow's timeout-minutes
}

resource "aws_iam_role_policy" "github_trainer" {
  name   = "ontime-sd-trainer"
  role   = aws_iam_role.github_trainer.id
  policy = data.aws_iam_policy_document.trainer.json
}

output "github_trainer_role_arn" {
  description = "Repository variable TRAINER_ROLE_ARN for the weekly-train workflow."
  value       = aws_iam_role.github_trainer.arn
}
