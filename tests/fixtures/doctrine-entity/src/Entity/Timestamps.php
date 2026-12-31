<?php

namespace App\Entity;

use Doctrine\ORM\Mapping as ORM;

trait Timestamps
{
    #[ORM\Column(name: 'created_at')]
    private \DateTimeImmutable $createdAt;
}
