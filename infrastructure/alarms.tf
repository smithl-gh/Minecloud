# Egress tripwire: real gameplay is well under 1 GB per 5 minutes even with
# six players. Crossing this threshold means something abnormal (flood relay,
# compromised instance) and deserves attention within minutes.
resource "aws_sns_topic" "egress_alerts" {
  name = "${var.project_name}-egress-alerts"
}

data "aws_iam_policy_document" "egress_alerts_publish" {
  statement {
    sid       = "AllowCloudWatchAlarmsToPublish"
    effect    = "Allow"
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.egress_alerts.arn]
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = [aws_cloudwatch_metric_alarm.egress.arn]
    }
  }
}

resource "aws_sns_topic_policy" "egress_alerts" {
  arn   = aws_sns_topic.egress_alerts.arn
  policy = data.aws_iam_policy_document.egress_alerts_publish.json
}

resource "aws_sns_topic_subscription" "egress_alerts_email" {
  count = var.egress_alarm_email == null ? 0 : 1

  topic_arn = aws_sns_topic.egress_alerts.arn
  protocol  = "email"
  endpoint  = var.egress_alarm_email
}

resource "aws_cloudwatch_metric_alarm" "egress" {
  alarm_name          = "${var.project_name}-egress-abnormal"
  alarm_description   = "Instance NetworkOut is far above gameplay levels; investigate immediately."
  namespace           = "AWS/EC2"
  metric_name         = "NetworkOut"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1073741824 # 1 GiB per 5-minute period
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.egress_alerts.arn]
  ok_actions          = [aws_sns_topic.egress_alerts.arn]

  dimensions = {
    InstanceId = aws_instance.minecraft.id
  }
}
