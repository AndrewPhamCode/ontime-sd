# Saved models (ADR-0067). One directory per trained week, written by the weekly
# job, read later by whatever serves predictions live.
#
# Unlike the handoff bucket this is not scratch: nothing here expires, because a
# model is the only record of exactly what produced a week's scores, and it
# cannot be rebuilt bit for bit once the data it was trained on has moved on.
# Versioning keeps an overwritten or deleted object recoverable. Each model is a
# few MB, so a year of weekly models costs well under a dollar a year.

resource "aws_s3_bucket" "models" {
  bucket_prefix = "ontime-sd-models-"
}

resource "aws_s3_bucket_public_access_block" "models" {
  bucket                  = aws_s3_bucket.models.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "models" {
  bucket = aws_s3_bucket.models.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "models" {
  bucket = aws_s3_bucket.models.id

  versioning_configuration {
    status = "Enabled"
  }
}

# Old versions of the "latest" pointer pile up one per week; keep 90 days of them.
# Current objects, the models themselves, are never expired.
resource "aws_s3_bucket_lifecycle_configuration" "models" {
  bucket = aws_s3_bucket.models.id

  rule {
    id     = "expire-old-versions"
    status = "Enabled"
    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 90
    }
  }

  depends_on = [aws_s3_bucket_versioning.models]
}

output "models_bucket" {
  description = "Repository variable MODELS_BUCKET for the weekly-train environment."
  value       = aws_s3_bucket.models.id
}
