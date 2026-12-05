resource "aws_vpc" "main" {
  cidr_block           = "10.42.0.0/16"
  enable_dns_hostnames = true
  enable_dns_support   = true
}

resource "aws_subnet" "public" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = "10.42.1.0/24"
  availability_zone       = var.subnet_az
  map_public_ip_on_launch = true
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
}

resource "aws_route" "internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.main.id
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

# Static rules are separate resources so Terraform does not reconcile or remove
# the /32 rules added interactively by /minecraft ip_add.
resource "aws_vpc_security_group_ingress_rule" "static_minecraft" {
  for_each = toset(var.allowed_minecraft_cidrs)

  security_group_id = aws_security_group.minecraft.id
  description       = "Static Minecraft operator-provided CIDR"
  ip_protocol       = "tcp"
  from_port         = 25565
  to_port           = 25565
  cidr_ipv4         = each.value
}

resource "aws_security_group" "minecraft" {
  name        = "${var.project_name}-minecraft"
  description = "Minecraft only; administration uses Session Manager"
  vpc_id      = aws_vpc.main.id

  egress {
    description = "Package downloads, SSM and AWS API access"
    protocol    = "-1"
    from_port   = 0
    to_port     = 0
    cidr_blocks = ["0.0.0.0/0"]
  }
}
